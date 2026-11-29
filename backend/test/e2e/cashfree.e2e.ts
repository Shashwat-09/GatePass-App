import { createHmac } from 'crypto';
import http from 'http';
import { AddressInfo } from 'net';
import { resetConfig } from '../../src/config/config';
import { BookingService } from '../../src/booking/booking.service';
import { B2bService } from '../../src/b2b/b2b.service';
import { B2bOrder, Booking, City, Notification, Ticket, Tier, User } from '../../src/db/entities';
import { CASHFREE_API_VERSION } from '../../src/payments/gateway';
import { In } from 'typeorm';
import { SWEEP_LOCK } from '../../src/payments/sweep';
import { approveChanges, auth, bootApp, Ctx, eventBySlug, login, tierByName } from '../helpers';

type Session = Awaited<ReturnType<typeof login>>;

// A small fake of the Cashfree PG API with two accounts: GatePass's own
// (customer bookings) and the main distributor's (B2B seller orders).
const ACCOUNTS: Record<string, string> = { 'TEST-GP-APP': 'cfsk_gp_secret', 'TEST-DIST-APP': 'cfsk_dist_secret' };
const GP_SECRET = ACCOUNTS['TEST-GP-APP'];
const DIST_SECRET = ACCOUNTS['TEST-DIST-APP'];
interface FakeOrder {
  app: string; order_id: string; order_amount: number; order_currency: string; order_status: string; payment_session_id: string;
  customer_details: { customer_id: string; customer_phone: string; customer_name?: string };
  order_meta?: { notify_url?: string; return_url?: string };
  order_tags?: Record<string, string>;
  order_expiry_time?: string;
}
const orders = new Map<string, FakeOrder>();
const payments = new Map<string, Array<{ cf_payment_id: string; order_id: string; payment_status: string; payment_amount: number; payment_currency: string; order_amount: number }>>();
const refunds = new Map<string, { refund_id: string; refund_amount: number; refund_status: string }>();
let refundsDown: false | 'down' | 'lost-answer' = false;
const terminated: string[] = [];
/** Test knobs: every Cashfree answer takes this long; a payment lands just as terminate is asked. */
let cfDelayMs = 0;
let payOnTerminate = false;
const getsFor = new Map<string, number>();
let calls = 0;
let seq = 0;

const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    calls++;
    const send = (code: number, obj: unknown) => {
      const out = () => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (cfDelayMs) setTimeout(out, cfDelayMs);
      else out();
    };
    const app = String(req.headers['x-client-id'] ?? '');
    if (!ACCOUNTS[app] || ACCOUNTS[app] !== req.headers['x-client-secret']) return send(401, { message: 'authentication Failed', code: 'request_failed', type: 'authentication_error' });
    if (req.headers['x-api-version'] !== CASHFREE_API_VERSION) return send(400, { message: 'x-api-version is missing', code: 'request_failed' });
    const url = req.url ?? '';
    if (req.method === 'POST' && url === '/pg/orders') {
      const b = JSON.parse(body);
      const bad = (m: string) => send(400, { message: m, code: 'request_invalid', type: 'invalid_request_error' });
      if (!/^[A-Za-z0-9_-]{3,45}$/.test(b.order_id ?? '')) return bad('order_id is invalid');
      // A number with at most two decimals, at least ₹1.
      if (typeof b.order_amount !== 'number' || !/^\d+(\.\d{1,2})?$/.test(String(b.order_amount)) || b.order_amount < 1) return bad('order_amount is invalid');
      if (b.order_currency !== 'INR') return bad('order_currency is invalid');
      if (!/^[A-Za-z0-9]{3,50}$/.test(b.customer_details?.customer_id ?? '')) return bad('customer_details.customer_id is invalid');
      if (!/^\d{10}$/.test(b.customer_details?.customer_phone ?? '')) return bad('customer_details.customer_phone is invalid');
      if (b.order_meta?.notify_url && !String(b.order_meta.notify_url).startsWith('https://')) return bad('order_meta.notify_url is invalid');
      // Cashfree's lifecycle docs: an order lives at least 5 minutes and at most 30 days.
      if (b.order_expiry_time !== undefined) {
        const t = Date.parse(b.order_expiry_time);
        if (!Number.isFinite(t) || t < Date.now() + 5 * 60_000 || t > Date.now() + 30 * 86400_000) return bad('order_expiry_time is invalid');
      }
      if (orders.has(b.order_id)) return send(409, { message: 'order with same id is already present', code: 'order_already_exists', type: 'invalid_request_error' });
      const o: FakeOrder = { ...b, app, order_status: 'ACTIVE', payment_session_id: `session_${++seq}_${b.order_id}` };
      orders.set(o.order_id, o);
      return send(200, { cf_order_id: String(seq), ...o });
    }
    const m = /^\/pg\/orders\/([^/]+)(\/payments|\/refunds(?:\/([^/]+))?)?$/.exec(url);
    const o = m && orders.get(decodeURIComponent(m[1]));
    if (!m || !o || o.app !== app) return send(404, { message: 'order not found', code: 'order_not_found', type: 'invalid_request_error' });
    if (req.method === 'GET' && !m[2]) {
      getsFor.set(o.order_id, (getsFor.get(o.order_id) ?? 0) + 1);
      return send(200, o);
    }
    if (req.method === 'PATCH' && !m[2]) {
      // Terminate: only an unpaid order with no payment still going through.
      if (JSON.parse(body).order_status !== 'TERMINATED') return send(400, { message: 'order_status is invalid', code: 'request_invalid' });
      if (payOnTerminate) {
        payOnTerminate = false;
        pay(o.order_id); // the buyer's payment succeeded a moment before
      }
      if (o.order_status !== 'ACTIVE') return send(400, { message: `order is ${o.order_status.toLowerCase()}`, code: 'order_not_active' });
      if ((payments.get(o.order_id) ?? []).some((x) => x.payment_status === 'PENDING')) return send(400, { message: 'transaction in progress', code: 'request_failed' });
      o.order_status = 'TERMINATED';
      terminated.push(o.order_id);
      return send(200, o);
    }
    if (req.method === 'GET' && m[2] === '/payments') return send(200, payments.get(o.order_id) ?? []);
    if (req.method === 'POST' && m[2] === '/refunds') {
      const b = JSON.parse(body);
      if (refundsDown === 'down') return send(502, { message: 'upstream timeout', code: 'api_error' });
      if (refunds.has(b.refund_id)) return send(409, { message: 'refund with same id exists', code: 'refund_already_exists', type: 'invalid_request_error' });
      refunds.set(b.refund_id, { refund_id: b.refund_id, refund_amount: b.refund_amount, refund_status: 'PENDING' });
      if (refundsDown === 'lost-answer') return send(504, { message: 'gateway timeout', code: 'api_error' }); // done, but the answer is lost
      return send(200, refunds.get(b.refund_id));
    }
    if (req.method === 'GET' && m[3]) {
      const r = refunds.get(decodeURIComponent(m[3]));
      return r ? send(200, r) : send(404, { message: 'refund not found', code: 'refund_not_found' });
    }
    return send(404, { message: 'not found' });
  });
});

// A fake Razorpay for bookings made before the switch to Cashfree (RAZORPAY_* keys still set).
const RZP_KEY = 'rzp_test_switch';
const RZP_SECRET = 'rzp_switch_secret';
const RZP_WEBHOOK = 'rzp_switch_webhook';
const rzpPayments = new Map<string, { id: string; status: string; amount: number; currency: string; order_id: string }>();
let rzpRefundsDown = false;
const rzpFake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.headers.authorization !== 'Basic ' + Buffer.from(`${RZP_KEY}:${RZP_SECRET}`).toString('base64')) return send(401, {});
    const m = /^\/v1\/payments\/([^/]+)(\/capture|\/refund)?$/.exec(req.url ?? '');
    const pm = m && rzpPayments.get(m[1]);
    if (!pm) return send(404, { error: { description: 'not found' } });
    if (m![2] === '/refund') {
      if (rzpRefundsDown) return send(502, { error: { description: 'gateway timeout' } });
      pm.status = 'refunded';
    }
    return send(200, pm);
  });
});
const rzpSign = (orderId: string, payId: string) => createHmac('sha256', RZP_SECRET).update(`${orderId}|${payId}`).digest('hex');

/** Cashfree marks the order paid (what its checkout does when the buyer pays). */
function pay(orderId: string, opts: { amount?: number; status?: string } = {}) {
  const o = orders.get(orderId)!;
  const status = opts.status ?? 'SUCCESS';
  const id = String(5_000_000_000 + ++seq);
  const list = payments.get(orderId) ?? [];
  list.push({ cf_payment_id: id, order_id: orderId, payment_status: status, payment_amount: opts.amount ?? o.order_amount, payment_currency: 'INR', order_amount: opts.amount ?? o.order_amount });
  payments.set(orderId, list);
  if (status === 'SUCCESS') o.order_status = 'PAID';
  return id;
}

/** A webhook exactly as Cashfree signs it: Base64(HMAC_SHA256(timestamp + raw body, secret key)). */
function signed(secret: string, payload: object, ts = String(Date.now())) {
  const raw = JSON.stringify(payload);
  return { raw, ts, sig: createHmac('sha256', secret).update(ts + raw).digest('base64') };
}
const successHook = (orderId: string, cfPaymentId: string, amountRupees: number) => ({
  data: {
    order: { order_id: orderId, order_amount: amountRupees, order_currency: 'INR', order_tags: null },
    payment: {
      cf_payment_id: cfPaymentId, payment_status: 'SUCCESS', payment_amount: amountRupees, payment_currency: 'INR',
      payment_message: 'Transaction success', payment_time: new Date().toISOString(), bank_reference: '1234567890', payment_group: 'upi',
    },
    customer_details: { customer_name: null, customer_id: 'x', customer_email: null, customer_phone: '9999999999' },
  },
  event_time: new Date().toISOString(),
  type: 'PAYMENT_SUCCESS_WEBHOOK',
});

describe('Cashfree gateway (e2e, fake Cashfree API)', () => {
  let ctx: Ctx;
  const savedEnv = { ...process.env };
  const distributorPhone = `94${String(Date.now()).slice(-8)}`;

  beforeAll(async () => {
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => rzpFake.listen(0, '127.0.0.1', () => r()));
    Object.assign(process.env, {
      // Razorpay was the gateway before; its keys stay set for bookings made with it.
      RAZORPAY_KEY_ID: RZP_KEY, RAZORPAY_KEY_SECRET: RZP_SECRET, RAZORPAY_WEBHOOK_SECRET: RZP_WEBHOOK,
      PAYMENT_GATEWAY: 'cashfree',
      CASHFREE_APP_ID: 'TEST-GP-APP', CASHFREE_SECRET_KEY: GP_SECRET, CASHFREE_ENV: 'sandbox',
      CASHFREE_B2B_APP_ID: 'TEST-DIST-APP', CASHFREE_B2B_SECRET_KEY: DIST_SECRET, CASHFREE_B2B_DISTRIBUTOR_PHONE: distributorPhone,
      CASHFREE_API_BASE: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/pg/`,
      // Razorpay B2B set up for the same distributor too: Cashfree wins for new orders.
      RAZORPAY_B2B_KEY_ID: 'rzp_test_unused', RAZORPAY_B2B_KEY_SECRET: 'unused', RAZORPAY_B2B_WEBHOOK_SECRET: 'unused',
      RAZORPAY_B2B_DISTRIBUTOR_PHONE: distributorPhone, RAZORPAY_API_BASE: `http://127.0.0.1:${(rzpFake.address() as AddressInfo).port}/v1/`,
      PUBLIC_BASE_URL: 'https://api.gatepass.test/',
    });
    resetConfig();
    ctx = await bootApp();
  });
  afterAll(async () => {
    await ctx.app.close();
    fake.close();
    rzpFake.close();
    process.env = savedEnv;
    resetConfig();
  });

  async function checkout(idem?: string) {
    const s = await login(ctx);
    const ev = await eventBySlug(ctx, 'neon-nights');
    const tier = await tierByName(ctx, ev.id, 'General');
    const req = ctx.http.post('/api/payment/book-ticket').set(auth(s.token));
    if (idem) req.set('idempotency-key', idem);
    const q = (await req.send({ eventId: ev.id, items: [{ tierId: tier.id, qty: 1 }] }).expect(200)).body.data;
    return { s, q, ev, tier };
  }
  const processOrder = (s: Session, q: { bookingId: string; orderRef: string }, payload: object = { cashfree_order_id: q.orderRef }) =>
    ctx.http.post('/api/payment/process-order').set(auth(s.token)).send({ bookingId: q.bookingId, orderRef: q.orderRef, gatewayPayload: payload });
  const bookingOf = (id: string) => ctx.ds.getRepository(Booking).findOneByOrFail({ id });

  describe('customer checkout', () => {
    it('creates a Cashfree order in rupees with the buyer, notify and return URLs, and hands the app its session', async () => {
      const { s, q } = await checkout();
      expect(q).toMatchObject({ gateway: 'cashfree', gatewayToken: 'cashfree', gatewayEnv: 'sandbox' });
      expect(q.orderRef).toMatch(new RegExp(`^${q.bookingCode}-[0-9a-f]{6}$`));
      const o = orders.get(q.orderRef)!;
      expect(q.paymentSessionId).toBe(o.payment_session_id);
      expect(o).toMatchObject({
        app: 'TEST-GP-APP', order_amount: q.payablePaise / 100, order_currency: 'INR',
        customer_details: { customer_id: s.userId.replace(/-/g, ''), customer_phone: s.phone },
        order_meta: { notify_url: 'https://api.gatepass.test/api/payment/cashfree/webhook', return_url: 'https://api.gatepass.test/pay/done' },
        order_tags: { kind: 'booking', bookingId: q.bookingId },
      });
      // The Cashfree order closes with the hold (10 minutes here, above Cashfree's 5-minute minimum).
      expect(Math.abs(Date.parse(o.order_expiry_time!) - Date.parse(q.expiresAt))).toBeLessThan(1000);
    });

    it('a retried book-ticket (same Idempotency-Key) gets the same order and its session again', async () => {
      const idem = `cf-idem-${Date.now()}`;
      const { s, q, ev, tier } = await checkout(idem);
      const again = (await ctx.http.post('/api/payment/book-ticket').set(auth(s.token)).set('idempotency-key', idem)
        .send({ eventId: ev.id, items: [{ tierId: tier.id, qty: 1 }] }).expect(200)).body.data;
      expect(again).toMatchObject({ bookingId: q.bookingId, orderRef: q.orderRef, paymentSessionId: q.paymentSessionId, gatewayEnv: 'sandbox' });
    });

    it('confirms only once Cashfree says the order is paid; the app’s word is not enough', async () => {
      const { s, q } = await checkout();
      // The SDK said "done" but Cashfree has no payment yet: keep waiting, nothing issued.
      const early = await processOrder(s, q).expect(202);
      expect(early.body.error.code).toBe('PAYMENT_PENDING');
      expect((await bookingOf(q.bookingId)).status).toBe('pending');
      const cfId = pay(q.orderRef);
      const ok = (await processOrder(s, q).expect(200)).body.data;
      expect(ok.bookingStatus).toBe('confirmed');
      expect(await bookingOf(q.bookingId)).toMatchObject({ status: 'confirmed', gateway: 'cashfree', txnId: `${q.orderRef}:${cfId}` });
      expect(await ctx.ds.getRepository(Ticket).countBy({ bookingId: q.bookingId })).toBe(1);
    });

    it('the app naming someone else’s paid order changes nothing: only the booking’s own order counts', async () => {
      const paid = await checkout();
      pay(paid.q.orderRef);
      const { s, q, tier } = await checkout();
      const held = (await ctx.ds.getRepository(Tier).findOneByOrFail({ id: tier.id })).reserved;
      // The claim is ignored: Cashfree is asked about this booking's own (unpaid) order.
      expect((await processOrder(s, q, { cashfree_order_id: paid.q.orderRef }).expect(202)).body.error.code).toBe('PAYMENT_PENDING');
      expect(await bookingOf(q.bookingId)).toMatchObject({ status: 'pending', txnId: null });
      expect(await ctx.ds.getRepository(Ticket).countBy({ bookingId: q.bookingId })).toBe(0);
      expect((await ctx.ds.getRepository(Tier).findOneByOrFail({ id: tier.id })).reserved).toBe(held); // still held, not released
      // Once its own order is paid, it confirms as normal.
      const cfId = pay(q.orderRef);
      const ok = (await processOrder(s, q).expect(200)).body.data;
      expect(ok.bookingStatus).toBe('confirmed');
      expect(await bookingOf(q.bookingId)).toMatchObject({ status: 'confirmed', gateway: 'cashfree', txnId: `${q.orderRef}:${cfId}` });
      expect(await ctx.ds.getRepository(Ticket).countBy({ bookingId: q.bookingId })).toBe(1);
    });

    it('refuses a paid order whose amount does not match the booking', async () => {
      const { s, q } = await checkout();
      const o = orders.get(q.orderRef)!;
      o.order_amount = 1; // paid ₹1 on an order that was changed
      pay(q.orderRef, { amount: 1 });
      const r = await processOrder(s, q).expect(422);
      expect(r.body.error).toMatchObject({ code: 'PAYMENT_FAILED', message: 'Amount mismatch' });
      expect((await bookingOf(q.bookingId)).status).toBe('failed');
      expect(await ctx.ds.getRepository(Ticket).countBy({ bookingId: q.bookingId })).toBe(0);
    });

    it('a failed payment fails the booking and returns the stock', async () => {
      const { s, q } = await checkout();
      pay(q.orderRef, { status: 'FAILED' });
      expect((await processOrder(s, q).expect(422)).body.error.message).toBe('Payment failed');
      expect((await bookingOf(q.bookingId)).status).toBe('failed');
    });

    it('webhook: checks the signature, confirms by order id and amount, and dedupes replays', async () => {
      const { q } = await checkout();
      const cfId = pay(q.orderRef);
      const hook = signed(GP_SECRET, successHook(q.orderRef, cfId, q.payablePaise / 100));
      const post = (sig: string, ts = hook.ts, raw = hook.raw) => ctx.http.post('/api/payment/cashfree/webhook')
        .set('content-type', 'application/json').set('x-webhook-signature', sig).set('x-webhook-timestamp', ts)
        .set('x-webhook-version', CASHFREE_API_VERSION).send(raw);

      await post('A'.repeat(44)).expect(401); // forged
      await post(hook.sig, String(Number(hook.ts) + 1)).expect(401); // signature for another timestamp
      await post(hook.sig, hook.ts, hook.raw.replace(String(q.payablePaise / 100), '1')).expect(401); // body changed
      await post(createHmac('sha256', DIST_SECRET).update(hook.ts + hook.raw).digest('base64')).expect(401); // the other account's key
      expect((await bookingOf(q.bookingId)).status).toBe('pending');

      expect((await post(hook.sig).expect(200)).body.data).toEqual({ received: true });
      expect(await bookingOf(q.bookingId)).toMatchObject({ status: 'confirmed', txnId: `${q.orderRef}:${cfId}` });
      // The same delivery again (a retry, or someone replaying it): processed once.
      expect((await post(hook.sig).expect(200)).body.data).toEqual({ duplicate: true });
      const resigned = signed(GP_SECRET, JSON.parse(hook.raw), String(Date.now() + 5));
      expect((await post(resigned.sig, resigned.ts, resigned.raw).expect(200)).body.data).toEqual({ duplicate: true });
      expect(await ctx.ds.getRepository(Ticket).countBy({ bookingId: q.bookingId })).toBe(1);
    });

    it('webhook: a wrong amount or an unknown order confirms nothing', async () => {
      const { q } = await checkout();
      const cfId = pay(q.orderRef);
      const low = signed(GP_SECRET, successHook(q.orderRef, cfId, 1));
      await ctx.http.post('/api/payment/cashfree/webhook').set('content-type', 'application/json')
        .set('x-webhook-signature', low.sig).set('x-webhook-timestamp', low.ts).send(low.raw).expect(200);
      expect((await bookingOf(q.bookingId)).status).toBe('pending');

      const unknown = signed(GP_SECRET, successHook('GP-NOPE-000000', '42', 100));
      expect((await ctx.http.post('/api/payment/cashfree/webhook').set('content-type', 'application/json')
        .set('x-webhook-signature', unknown.sig).set('x-webhook-timestamp', unknown.ts).send(unknown.raw).expect(200)).body.data).toEqual({ received: true });

      const failed = signed(GP_SECRET, { ...successHook(q.orderRef, '43', q.payablePaise / 100), type: 'PAYMENT_FAILED_WEBHOOK' });
      await ctx.http.post('/api/payment/cashfree/webhook').set('content-type', 'application/json')
        .set('x-webhook-signature', failed.sig).set('x-webhook-timestamp', failed.ts).send(failed.raw).expect(200);
      expect((await bookingOf(q.bookingId)).status).toBe('pending');
    });

    it('refunds through Cashfree when the tickets sold out mid-payment; a failed refund is retried, never doubled', async () => {
      const svc = ctx.app.get(BookingService);
      const admin = await login(ctx);
      await ctx.ds.getRepository(User).update({ id: admin.userId }, { role: 'admin' });
      const { s, q, tier } = await checkout();
      await ctx.ds.getRepository(Booking).update({ id: q.bookingId }, { expiresAt: new Date(Date.now() - 1000) });
      await svc.expireStaleBookings();
      const stock = await ctx.ds.getRepository(Tier).findOneByOrFail({ id: tier.id });
      await ctx.ds.getRepository(Tier).update({ id: tier.id }, { quantity: stock.sold + stock.reserved });
      try {
        const cfId = pay(q.orderRef);
        refundsDown = 'down';
        await processOrder(s, q).expect(422);
        expect((await bookingOf(q.bookingId)).status).toBe('refund_pending');
        const inbox = (u: string) => ctx.ds.getRepository(Notification).find({ where: { userId: u }, order: { createdAt: 'DESC' } });
        expect((await inbox(s.userId))[0].title).toBe('Sold out: your money is being returned');
        const told = (await inbox(admin.userId))[0];
        expect(told.title).toBe('Payment return failed, retrying');
        expect(told.body).toContain(`${q.orderRef}:${cfId}`);
        expect(told.body).toContain('return it from the Cashfree dashboard');

        expect(await svc.retryRefunds(20, 0)).toBe(0); // still down
        // Cashfree takes the refund but the answer is lost: the next retry finds it instead of refunding twice.
        refundsDown = 'lost-answer';
        expect(await svc.retryRefunds(20, 0)).toBe(0);
        refundsDown = false;
        expect(await svc.retryRefunds(20, 0)).toBe(1);
        expect((await bookingOf(q.bookingId)).status).toBe('refunded');
        const mine = [...refunds.values()].filter((r) => r.refund_id === `RF${cfId}`);
        expect(mine).toEqual([{ refund_id: `RF${cfId}`, refund_amount: q.payablePaise / 100, refund_status: 'PENDING' }]);
        expect((await inbox(s.userId))[0].title).toBe('Your payment was returned');
        expect(await svc.retryRefunds(20, 0)).toBe(0);
      } finally {
        refundsDown = false;
        await ctx.ds.getRepository(Tier).update({ id: tier.id }, { quantity: stock.quantity });
      }
    });
  });

  describe('customer: races and sweeps', () => {
    const inboxOf = (userId: string) => ctx.ds.getRepository(Notification).find({ where: { userId }, order: { createdAt: 'DESC' } });

    it('process-order never says "confirmed" when a webhook meanwhile sent the payment back', async () => {
      const svc = ctx.app.get(BookingService);
      const { s, q } = await checkout();
      pay(q.orderRef);
      const gw = svc.gatewayFor('cashfree')!;
      const real = gw.verifyClientPayment.bind(gw);
      const spy = jest.spyOn(gw, 'verifyClientPayment').mockImplementationOnce(async (b, p) => {
        const r = await real(b, p);
        // A webhook for the same payment found the tickets sold out and returned the money, just now.
        await ctx.ds.getRepository(Booking).update({ id: q.bookingId }, { status: 'refund_pending' });
        return r;
      });
      try {
        const r = await processOrder(s, q).expect(422);
        expect(r.body.error).toMatchObject({ code: 'PAYMENT_FAILED', message: 'This booking could not be completed; your payment is being returned' });
        expect(await ctx.ds.getRepository(Ticket).countBy({ bookingId: q.bookingId })).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('the retry job waits two minutes after the first attempt, and two retries at once return a payment once', async () => {
      const svc = ctx.app.get(BookingService);
      const { s, q, tier } = await checkout();
      await ctx.ds.getRepository(Booking).update({ id: q.bookingId }, { expiresAt: new Date(Date.now() - 1000) });
      await svc.expireStaleBookings();
      const stock = await ctx.ds.getRepository(Tier).findOneByOrFail({ id: tier.id });
      await ctx.ds.getRepository(Tier).update({ id: tier.id }, { quantity: stock.sold + stock.reserved });
      try {
        pay(q.orderRef);
        refundsDown = 'down';
        await processOrder(s, q).expect(422);
        refundsDown = false;
        expect(await svc.retryRefunds()).toBe(0); // the first attempt was just now
        expect((await bookingOf(q.bookingId)).status).toBe('refund_pending');
        const [a, b] = await Promise.all([svc.retryRefunds(20, 0), svc.retryRefunds(20, 0)]);
        expect(a + b).toBe(1);
        expect((await bookingOf(q.bookingId)).status).toBe('refunded');
        expect((await inboxOf(s.userId)).filter((n) => n.title === 'Your payment was returned')).toHaveLength(1);
      } finally {
        refundsDown = false;
        await ctx.ds.getRepository(Tier).update({ id: tier.id }, { quantity: stock.quantity });
      }
    });

    it('the expiry sweep asks Cashfree first: paid → confirmed, in flight → kept (and not asked again for a while), stuck past an hour → expired', async () => {
      const svc = ctx.app.get(BookingService);
      const paid = await checkout();
      const inFlight = await checkout();
      const stuck = await checkout();
      const nothing = await checkout();
      pay(paid.q.orderRef);
      pay(inFlight.q.orderRef, { status: 'PENDING' });
      pay(stuck.q.orderRef, { status: 'PENDING' });
      const past = new Date(Date.now() - 1000);
      await ctx.ds.getRepository(Booking).update({ id: In([paid.q.bookingId, inFlight.q.bookingId, nothing.q.bookingId]) }, { expiresAt: past });
      await ctx.ds.getRepository(Booking).update({ id: stuck.q.bookingId }, { expiresAt: new Date(Date.now() - 2 * 3_600_000) });
      await svc.expireStaleBookings();
      expect((await bookingOf(paid.q.bookingId)).status).toBe('confirmed');
      expect((await bookingOf(inFlight.q.bookingId)).status).toBe('pending');
      expect((await bookingOf(stuck.q.bookingId)).status).toBe('expired');
      expect((await bookingOf(nothing.q.bookingId)).status).toBe('expired');
      const asked = getsFor.get(inFlight.q.orderRef);
      await svc.expireStaleBookings();
      expect(getsFor.get(inFlight.q.orderRef)).toBe(asked); // left alone for five minutes
      expect((await bookingOf(inFlight.q.bookingId)).status).toBe('pending');
    });
  });

  describe('after a switch: each booking stays with the gateway it was made with', () => {
    const inboxOf = (userId: string) => ctx.ds.getRepository(Notification).find({ where: { userId }, order: { createdAt: 'DESC' } });
    /** A booking made while Razorpay was the gateway (before PAYMENT_GATEWAY=cashfree). */
    async function razorpayBooking(n: string) {
      const c = await checkout();
      const orderRef = `order_sw_${n}_${Date.now()}`;
      await ctx.ds.getRepository(Booking).update({ id: c.q.bookingId }, { gateway: 'razorpay', orderRef });
      return { ...c, q: { ...c.q, orderRef } };
    }
    const rzpHook = (orderId: string, payId: string, amount: number) => {
      const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: payId, order_id: orderId, amount, status: 'captured' } } } });
      return ctx.http.post('/api/payment/webhook').set('content-type', 'application/json')
        .set('x-razorpay-signature', createHmac('sha256', RZP_WEBHOOK).update(raw).digest('hex')).set('x-razorpay-event-id', `evt_${payId}`).send(raw);
    };
    async function soldOut(tier: { id: string }, run: () => Promise<void>) {
      const stock = await ctx.ds.getRepository(Tier).findOneByOrFail({ id: tier.id });
      await ctx.ds.getRepository(Tier).update({ id: tier.id }, { quantity: stock.sold + stock.reserved });
      try {
        await run();
      } finally {
        await ctx.ds.getRepository(Tier).update({ id: tier.id }, { quantity: stock.quantity });
      }
    }

    it('Razorpay’s webhook still confirms a Razorpay booking; it can’t touch a Cashfree one', async () => {
      const { q } = await razorpayBooking('wh');
      expect((await rzpHook(q.orderRef, 'pay_sw_wh', q.payablePaise).expect(200)).body.data).toEqual({ received: true });
      expect(await bookingOf(q.bookingId)).toMatchObject({ status: 'confirmed', txnId: 'pay_sw_wh' });

      const cf = await checkout();
      await rzpHook(cf.q.orderRef, 'pay_sw_wh2', cf.q.payablePaise).expect(200);
      expect((await bookingOf(cf.q.bookingId)).status).toBe('pending');
    });

    it('process-order verifies a Razorpay booking with Razorpay, not Cashfree', async () => {
      const { s, q } = await razorpayBooking('po');
      rzpPayments.set('pay_sw_po', { id: 'pay_sw_po', status: 'captured', amount: q.payablePaise, currency: 'INR', order_id: q.orderRef });
      const before = calls;
      const r = (await processOrder(s, q, { razorpay_payment_id: 'pay_sw_po', razorpay_order_id: q.orderRef, razorpay_signature: rzpSign(q.orderRef, 'pay_sw_po') }).expect(200)).body.data;
      expect(r.bookingStatus).toBe('confirmed');
      expect(calls).toBe(before); // Cashfree was never asked
    });

    it('a Razorpay booking is refunded through Razorpay, and its failed refund is retried with the Cashfree ones', async () => {
      const svc = ctx.app.get(BookingService);
      const admin = await login(ctx);
      await ctx.ds.getRepository(User).update({ id: admin.userId }, { role: 'admin' });
      const r1 = await razorpayBooking('rf');
      const c1 = await checkout();
      for (const id of [r1.q.bookingId, c1.q.bookingId]) await ctx.ds.getRepository(Booking).update({ id }, { expiresAt: new Date(Date.now() - 1000) });
      await svc.expireStaleBookings();
      await soldOut(r1.tier, async () => {
        rzpPayments.set('pay_sw_rf', { id: 'pay_sw_rf', status: 'captured', amount: r1.q.payablePaise, currency: 'INR', order_id: r1.q.orderRef });
        const cfId = pay(c1.q.orderRef);
        rzpRefundsDown = true;
        refundsDown = 'down';
        try {
          await processOrder(r1.s, r1.q, { razorpay_payment_id: 'pay_sw_rf', razorpay_order_id: r1.q.orderRef, razorpay_signature: rzpSign(r1.q.orderRef, 'pay_sw_rf') }).expect(422);
          expect((await inboxOf(admin.userId))[0]).toMatchObject({ title: 'Payment return failed, retrying' });
          expect((await inboxOf(admin.userId))[0].body).toContain('return it from the Razorpay dashboard');
          await processOrder(c1.s, c1.q).expect(422);
          expect((await inboxOf(admin.userId))[0].body).toContain('return it from the Cashfree dashboard');
          expect(await svc.retryRefunds(20, 0)).toBe(0);
        } finally {
          rzpRefundsDown = false;
          refundsDown = false;
        }
        expect(await svc.retryRefunds(20, 0)).toBe(2); // both gateways, each through its own
        expect((await bookingOf(r1.q.bookingId)).status).toBe('refunded');
        expect(rzpPayments.get('pay_sw_rf')!.status).toBe('refunded');
        expect((await bookingOf(c1.q.bookingId)).status).toBe('refunded');
        expect(refunds.has(`RF${cfId}`)).toBe(true);
      });
    });

    it('a booking whose gateway is no longer set up is never verified by another one, and its refund is flagged for doing by hand', async () => {
      const svc = ctx.app.get(BookingService);
      const admin = await login(ctx);
      await ctx.ds.getRepository(User).update({ id: admin.userId }, { role: 'admin' });
      const { s, q, tier } = await checkout();
      // Made with YouPI, whose settings are gone now.
      await ctx.ds.getRepository(Booking).update({ id: q.bookingId }, { gateway: 'youpi' });
      const before = calls;
      await processOrder(s, q, { youpi: true }).expect(500);
      expect(calls).toBe(before);
      expect((await bookingOf(q.bookingId)).status).toBe('pending');

      await ctx.ds.getRepository(Booking).update({ id: q.bookingId }, { expiresAt: new Date(Date.now() - 1000) });
      await svc.expireStaleBookings();
      await soldOut(tier, async () => {
        await expect(svc.confirm(q.bookingId, `youpi_sw_${Date.now()}`)).rejects.toThrow(/sold out/i);
      });
      expect((await bookingOf(q.bookingId)).status).toBe('refund_pending');
      const told = (await inboxOf(admin.userId))[0];
      expect(told.title).toBe('Payment to return by hand');
      expect(told.body).toContain('by UPI');
      expect(await svc.retryRefunds(20, 0)).toBe(0); // and it isn't pretended to be retried
      expect((await bookingOf(q.bookingId)).status).toBe('refund_pending');
    });
  });

  describe('B2B: sellers pay the distributor’s own Cashfree account', () => {
    let dist: Session;
    let seller: Session;
    let tierId: string;
    const as = (s: Session) => ({
      get: (p: string) => ctx.http.get(`/api/${p}`).set(auth(s.token)),
      post: (p: string, b: object = {}) => ctx.http.post(`/api/${p}`).set(auth(s.token)).send(b),
      put: (p: string, b: object) => ctx.http.put(`/api/${p}`).set(auth(s.token)).send(b),
    });

    beforeAll(async () => {
      dist = await login(ctx, distributorPhone);
      seller = await login(ctx);
      const org = await login(ctx);
      await ctx.ds.getRepository(User).update({ phone: distributorPhone }, { role: 'admin', extraRoles: ['distributor'] });
      await ctx.ds.getRepository(User).update({ phone: org.phone }, { role: 'organiser' });
      const cityId = (await ctx.ds.getRepository(City).findOneByOrFail({ name: 'Pune' })).id;
      const ev = (await as(org).post('organiser/events', { title: 'Cash Fest', cityId, venueName: 'Lawns', startDate: new Date(Date.now() + 8 * 86400_000).toISOString() }).expect(200)).body.data;
      tierId = (await as(org).post(`organiser/events/${ev.id}/tiers`, { name: 'Floor', pricePaise: 150000, quantity: 30, b2bPricePaise: 100000 }).expect(200)).body.data.id;
      await as(org).post(`organiser/events/${ev.id}/status`, { status: 'live' }).expect(200);
      await approveChanges(ctx, ev.id);
      await as(org).put(`organiser/events/${ev.id}`, { b2bEnabled: true }).expect(200);
      await as(dist).put('distributor/profile', { upiId: 'owner@okaxis', payeeName: 'Owner' }).expect(200);
      await as(dist).post('distributor/sellers', { phone: seller.phone, name: 'Ravi Tickets' }).expect(200);
      await as(dist).put('distributor/prices', { tierId, pricePaise: 110000 }).expect(200);
    });

    const order = async (phone: string) => (await as(seller).post('reseller/orders', { tierId, quantity: 2, recipients: [{ phone, qty: 2 }] }).expect(200)).body.data;

    it('the order is a Cashfree order on the distributor’s account (Cashfree wins over Razorpay); paying confirms it', async () => {
      const before = calls;
      const o = await order('9876522221');
      expect(calls).toBeGreaterThan(before);
      expect(o).toMatchObject({ status: 'awaiting_payment', autoConfirm: true, gateway: 'cashfree', razorpay: null, totalPaise: 220000 });
      expect(o.cashfree).toEqual({ orderId: expect.stringMatching(new RegExp(`^${o.code}-[0-9a-f]{6}$`)), paymentSessionId: expect.stringMatching(/^session_/), environment: 'sandbox' });
      expect(orders.get(o.cashfree.orderId)).toMatchObject({
        app: 'TEST-DIST-APP', order_amount: 2200, customer_details: { customer_phone: seller.phone },
        order_meta: { notify_url: 'https://api.gatepass.test/api/payment/cashfree/b2b-webhook' }, order_tags: { kind: 'b2b', orderId: o.id },
      });
      // The Cashfree order closes with the distributor's hold (30 minutes by default).
      expect(Math.abs(Date.parse(orders.get(o.cashfree.orderId)!.order_expiry_time!) - Date.parse(o.expiresAt))).toBeLessThan(1000);

      // Opening the payment again hands back the same order's session.
      const again = (await as(seller).post(`reseller/orders/${o.id}/pay`).expect(200)).body.data;
      expect(again.cashfree).toEqual(o.cashfree);
      // Not paid yet: nothing goes out.
      expect((await as(seller).post(`reseller/orders/${o.id}/cashfree`).expect(200)).body.data.status).toBe('awaiting_payment');

      const cfId = pay(o.cashfree.orderId);
      const done = (await as(seller).post(`reseller/orders/${o.id}/cashfree`).expect(200)).body.data;
      expect(done.status).toBe('paid');
      const saved = await ctx.ds.getRepository(B2bOrder).findOneByOrFail({ id: o.id });
      expect(saved).toMatchObject({ status: 'paid', gateway: 'cashfree', utr: cfId });
      expect(saved.bookingIds).toHaveLength(1);
    });

    it('a payment for less than the order is refused', async () => {
      const o = await order('9876522222');
      orders.get(o.cashfree.orderId)!.order_amount = 100;
      pay(o.cashfree.orderId);
      const r = await as(seller).post(`reseller/orders/${o.id}/cashfree`).expect(422);
      expect(r.body.error.message).toBe('Amount mismatch');
      expect((await ctx.ds.getRepository(B2bOrder).findOneByOrFail({ id: o.id })).status).toBe('awaiting_payment');
    });

    it('the distributor’s Cashfree webhook confirms the order by itself, signed with that account’s key', async () => {
      const o = await order('9876522223');
      const cfId = pay(o.cashfree.orderId);
      const body = successHook(o.cashfree.orderId, cfId, 2200);
      const post = (h: ReturnType<typeof signed>, path = 'b2b-webhook') => ctx.http.post(`/api/payment/cashfree/${path}`)
        .set('content-type', 'application/json').set('x-webhook-signature', h.sig).set('x-webhook-timestamp', h.ts).send(h.raw);
      await post(signed(GP_SECRET, body)).expect(401); // GatePass's key is not the distributor's
      const good = signed(DIST_SECRET, body);
      await post(good, 'webhook').expect(401); // and the customer route doesn't take the distributor's key
      expect((await post(good).expect(200)).body.data).toEqual({ received: true });
      expect(await ctx.ds.getRepository(B2bOrder).findOneByOrFail({ id: o.id })).toMatchObject({ status: 'paid', utr: cfId });
      expect((await post(good).expect(200)).body.data).toEqual({ duplicate: true });
      const inbox = await ctx.ds.getRepository(Notification).find({ where: { userId: dist.userId }, order: { createdAt: 'DESC' } });
      expect(inbox[0].title).toBe('Payment received');
    });

    const b2bHook = (orderId: string, cfId: string, rupees = 2200) => {
      const h = signed(DIST_SECRET, successHook(orderId, cfId, rupees));
      return ctx.http.post('/api/payment/cashfree/b2b-webhook').set('content-type', 'application/json')
        .set('x-webhook-signature', h.sig).set('x-webhook-timestamp', h.ts).send(h.raw);
    };
    const saved = (id: string) => ctx.ds.getRepository(B2bOrder).findOneByOrFail({ id });
    const inboxOf = (userId: string) => ctx.ds.getRepository(Notification).find({ where: { userId }, order: { createdAt: 'DESC' } });

    it('a signed B2B webhook only settles that distributor’s Cashfree orders', async () => {
      // An order on another gateway with the same reference: untouched.
      const a = await order('9876522231');
      await ctx.ds.getRepository(B2bOrder).update({ id: a.id }, { gateway: 'razorpay' });
      const cfA = pay(a.cashfree.orderId);
      await b2bHook(a.cashfree.orderId, cfA).expect(200);
      expect((await saved(a.id)).status).toBe('awaiting_payment');
      await ctx.ds.getRepository(B2bOrder).update({ id: a.id }, { gateway: 'cashfree' });

      // An order of another distributor: untouched.
      const b = await order('9876522232');
      const other = await login(ctx);
      await ctx.ds.getRepository(B2bOrder).update({ id: b.id }, { distributorId: other.userId });
      const cfB = pay(b.cashfree.orderId);
      await b2bHook(b.cashfree.orderId, cfB).expect(200);
      expect((await saved(b.id)).status).toBe('awaiting_payment');
    });

    it('cancelling asks Cashfree first: unpaid → the Cashfree order is ended, then the order is cancelled', async () => {
      const o = await order('9876522241');
      const r = (await as(seller).post(`reseller/orders/${o.id}/cancel`).expect(200)).body.data;
      expect(r.status).toBe('cancelled');
      expect(terminated).toContain(o.cashfree.orderId);
      expect(orders.get(o.cashfree.orderId)!.order_status).toBe('TERMINATED');
    });

    it('cancelling an order Cashfree already took the money for confirms it instead', async () => {
      const o = await order('9876522242');
      const cfId = pay(o.cashfree.orderId);
      const r = await as(seller).post(`reseller/orders/${o.id}/cancel`).expect(409);
      expect(r.body.error.message).toContain('has just been paid');
      expect(await saved(o.id)).toMatchObject({ status: 'paid', utr: cfId });
      expect(terminated).not.toContain(o.cashfree.orderId);
    });

    it('cancelling while a payment is going through is refused with a clear message', async () => {
      const o = await order('9876522243');
      pay(o.cashfree.orderId, { status: 'PENDING' });
      const r = await as(dist).post(`distributor/orders/${o.id}/cancel`).expect(409);
      expect(r.body.error.message).toContain('still going through');
      expect((await saved(o.id)).status).toBe('awaiting_payment');
      expect(terminated).not.toContain(o.cashfree.orderId);
    });

    it('expiry asks Cashfree too: unpaid ends the Cashfree order, paid confirms, in flight waits', async () => {
      const svc = ctx.app.get(B2bService);
      const unpaid = await order('9876522251');
      const paidLate = await order('9876522252');
      const inFlight = await order('9876522253');
      const cfPaid = pay(paidLate.cashfree.orderId);
      pay(inFlight.cashfree.orderId, { status: 'PENDING' });
      await ctx.ds.getRepository(B2bOrder).update({ id: In([unpaid.id, paidLate.id, inFlight.id]) }, { expiresAt: new Date(Date.now() - 1000) });
      await svc.expireDue();
      expect((await saved(unpaid.id)).status).toBe('expired');
      expect(terminated).toContain(unpaid.cashfree.orderId);
      expect(await saved(paidLate.id)).toMatchObject({ status: 'paid', utr: cfPaid });
      expect((await saved(inFlight.id)).status).toBe('awaiting_payment');
    });

    it('a payment that lands after the order was cancelled is refunded once, and both sides are told', async () => {
      const o = await order('9876522261');
      await as(seller).post(`reseller/orders/${o.id}/cancel`).expect(200);
      // A payment started before the cancel still succeeds at Cashfree (its transaction time limit).
      const cfId = pay(o.cashfree.orderId);
      expect((await b2bHook(o.cashfree.orderId, cfId).expect(200)).body.data).toEqual({ received: true });
      expect((await saved(o.id)).status).toBe('refunded');
      expect((await saved(o.id)).bookingIds).toEqual([]);
      expect(refunds.get(`RF${cfId}`)).toMatchObject({ refund_amount: 2200 });
      expect((await inboxOf(dist.userId))[0]).toMatchObject({ title: 'Late payment returned' });
      expect((await inboxOf(dist.userId))[0].body).toContain('after the order was cancelled');
      expect((await inboxOf(seller.userId))[0]).toMatchObject({ title: 'Your payment was returned' });
      // A retried webhook, or the seller tapping again: nothing more happens.
      expect((await b2bHook(o.cashfree.orderId, cfId).expect(200)).body.data).toEqual({ duplicate: true });
      await as(seller).post(`reseller/orders/${o.id}/cashfree`).expect(200);
      expect([...refunds.keys()].filter((k) => k === `RF${cfId}`)).toHaveLength(1);
      expect((await inboxOf(dist.userId)).filter((n) => n.title === 'Late payment returned' && n.body.includes(o.code))).toHaveLength(1);

      // Final: nothing can issue tickets for this money afterwards, even with stock free.
      const view = (await as(seller).get(`reseller/orders/${o.id}`).expect(200)).body.data;
      expect(view.status).toBe('refunded');
      await as(dist).post(`distributor/orders/${o.id}/confirm`).expect(409);
      await ctx.app.get(B2bService).expireDue();
      // A second payment on the same order is returned too, and still no tickets.
      const cf2 = String(Number(cfId) + 1_000_000);
      expect((await b2bHook(o.cashfree.orderId, cf2).expect(200)).body.data).toEqual({ received: true });
      expect(refunds.has(`RF${cf2}`)).toBe(true);
      expect(await saved(o.id)).toMatchObject({ status: 'refunded', bookingIds: [] });
    });

    it('a payment after the hold lapsed and the tickets sold is refunded, not retried forever', async () => {
      const o = await order('9876522262');
      await ctx.ds.getRepository(B2bOrder).update({ id: o.id }, { expiresAt: new Date(Date.now() - 1000) });
      await ctx.app.get(B2bService).expireDue();
      expect((await saved(o.id)).status).toBe('expired');
      const tier = await ctx.ds.getRepository(Tier).findOneByOrFail({ id: tierId });
      await ctx.ds.getRepository(Tier).update({ id: tierId }, { quantity: tier.sold + tier.reserved });
      try {
        // Cashfree: a payment begun before expiry can still succeed (EXPIRED → PAID).
        orders.get(o.cashfree.orderId)!.order_status = 'ACTIVE';
        const cfId = pay(o.cashfree.orderId);
        expect((await b2bHook(o.cashfree.orderId, cfId).expect(200)).body.data).toEqual({ received: true });
        expect((await saved(o.id)).status).toBe('refunded');
        expect(refunds.get(`RF${cfId}`)).toMatchObject({ refund_amount: 2200 });
        expect((await inboxOf(dist.userId))[0].body).toContain('tickets were sold');
      } finally {
        await ctx.ds.getRepository(Tier).update({ id: tierId }, { quantity: tier.quantity });
      }
      // Stock is free again: the seller's tap still issues nothing for money already returned.
      await as(seller).post(`reseller/orders/${o.id}/cashfree`).expect(200);
      expect(await saved(o.id)).toMatchObject({ status: 'refunded', bookingIds: [] });
    });

    it('if the late refund fails, the distributor is told to refund it by hand', async () => {
      const o = await order('9876522263');
      await as(seller).post(`reseller/orders/${o.id}/cancel`).expect(200);
      const cfId = pay(o.cashfree.orderId);
      refundsDown = 'down';
      try {
        await b2bHook(o.cashfree.orderId, cfId).expect(200);
      } finally {
        refundsDown = false;
      }
      const told = (await inboxOf(dist.userId))[0];
      expect(told.title).toBe('Payment to return by hand');
      expect(told.body).toContain('Cashfree dashboard');
      expect(told.body).toContain(cfId);
      expect((await inboxOf(seller.userId))[0].title).toBe('Your money is being returned');
      // Final as well: the distributor returns it by hand; no tickets ever go out for it.
      expect((await saved(o.id)).status).toBe('refund_due');
      await as(seller).post(`reseller/orders/${o.id}/cashfree`).expect(200);
      expect(await saved(o.id)).toMatchObject({ status: 'refund_due', bookingIds: [] });
    });

    it('a payment landing on an order cancelled at that very moment is returned, and the webhook stops retrying', async () => {
      const svc = ctx.app.get(B2bService) as unknown as { settle: (o: B2bOrder, utr?: string | null) => Promise<B2bOrder> };
      const o = await order('9876522281');
      const cfId = pay(o.cashfree.orderId);
      const real = svc.settle.bind(svc);
      const spy = jest.spyOn(svc, 'settle').mockImplementationOnce(async (x, utr) => {
        await ctx.ds.getRepository(B2bOrder).update({ id: x.id }, { status: 'cancelled' }); // the cancel won the race
        return real(x, utr);
      });
      try {
        expect((await b2bHook(o.cashfree.orderId, cfId).expect(200)).body.data).toEqual({ received: true });
      } finally {
        spy.mockRestore();
      }
      expect(await saved(o.id)).toMatchObject({ status: 'refunded', bookingIds: [] });
      expect(refunds.has(`RF${cfId}`)).toBe(true);
    });

    it('"Payment received" goes out once, even if the same payment is settled twice', async () => {
      const svc = ctx.app.get(B2bService) as unknown as { settle: (o: B2bOrder, utr?: string | null) => Promise<B2bOrder> };
      const o = await order('9876522282');
      const cfId = pay(o.cashfree.orderId);
      const stale = await saved(o.id);
      await svc.settle(stale, cfId);
      await svc.settle(stale, cfId); // a second path with the same old copy of the order
      const received = (await inboxOf(dist.userId)).filter((n) => n.title === 'Payment received' && n.body.includes(o.code));
      expect(received).toHaveLength(1);
    });

    it('the sweep: other orders first, at most a set number of Cashfree orders per run, one sweep at a time', async () => {
      const svc = ctx.app.get(B2bService);
      const plain = await order('9876522291');
      await ctx.ds.getRepository(B2bOrder).update({ id: plain.id }, { gateway: null, gatewayRef: null }); // a UPI + UTR order
      const cfs = [await order('9876522292'), await order('9876522293'), await order('9876522294')];
      await ctx.ds.getRepository(B2bOrder).update({ id: In([plain.id, ...cfs.map((x) => x.id)]) }, { expiresAt: new Date(Date.now() - 1000) });
      const per = B2bService.CF_PER_TICK;
      B2bService.CF_PER_TICK = 2;
      cfDelayMs = 200;
      try {
        const [a, b] = await Promise.all([svc.expireDue(), svc.expireDue()]);
        expect(b).toBe(0); // the second run found one already going
        expect(a).toBe(3); // the plain order + two Cashfree ones
        expect((await saved(plain.id)).status).toBe('expired');
        const left = (await Promise.all(cfs.map((x) => saved(x.id)))).filter((x) => x.status === 'awaiting_payment');
        expect(left).toHaveLength(1);
        expect(terminated.filter((id) => cfs.some((x) => x.cashfree.orderId === id))).toHaveLength(2); // each asked once
        expect(await svc.expireDue()).toBe(1); // the next run takes the rest
      } finally {
        B2bService.CF_PER_TICK = per;
        cfDelayMs = 0;
      }
    });

    it('the sweep does nothing while another instance holds its lock', async () => {
      const o = await order('9876522295');
      await ctx.ds.getRepository(B2bOrder).update({ id: o.id }, { expiresAt: new Date(Date.now() - 1000) });
      const qr = ctx.ds.createQueryRunner();
      await qr.connect();
      try {
        await qr.query('SELECT pg_advisory_lock($1)', [SWEEP_LOCK.b2bExpiry]);
        expect(await ctx.app.get(B2bService).expireDue()).toBe(0);
        expect((await saved(o.id)).status).toBe('awaiting_payment');
        await qr.query('SELECT pg_advisory_unlock($1)', [SWEEP_LOCK.b2bExpiry]);
      } finally {
        await qr.release();
      }
      expect(await ctx.app.get(B2bService).expireDue()).toBe(1);
    });

    it('a payment stuck "in flight" an hour past the hold no longer holds the order: it expires and can be cancelled', async () => {
      const svc = ctx.app.get(B2bService);
      const a = await order('9876522301');
      pay(a.cashfree.orderId, { status: 'PENDING' });
      await ctx.ds.getRepository(B2bOrder).update({ id: a.id }, { expiresAt: new Date(Date.now() - 2 * 3_600_000) });
      await svc.expireDue();
      expect((await saved(a.id)).status).toBe('expired');

      const b = await order('9876522302');
      pay(b.cashfree.orderId, { status: 'PENDING' });
      await ctx.ds.getRepository(B2bOrder).update({ id: b.id }, { expiresAt: new Date(Date.now() - 2 * 3_600_000) });
      // (not swept yet) the seller can cancel it now
      const db = await saved(b.id);
      expect(db.status).toBe('awaiting_payment');
      await as(seller).post(`reseller/orders/${b.id}/cancel`).expect(200);
      expect((await saved(b.id)).status).toBe('cancelled');
    });

    it('cancel works when Cashfree can never answer for the order (unknown there, or no Cashfree for that distributor)', async () => {
      const a = await order('9876522311');
      await ctx.ds.getRepository(B2bOrder).update({ id: a.id }, { gatewayRef: 'NOT-AT-CASHFREE-000' }); // 404 at Cashfree (keys or environment changed)
      await as(seller).post(`reseller/orders/${a.id}/cancel`).expect(200);
      expect((await saved(a.id)).status).toBe('cancelled');

      const b = await order('9876522312');
      const other = await login(ctx);
      await ctx.ds.getRepository(B2bOrder).update({ id: b.id }, { distributorId: other.userId }); // nobody's Cashfree keys
      await as(seller).post(`reseller/orders/${b.id}/cancel`).expect(200);
      expect((await saved(b.id)).status).toBe('cancelled');
    });

    it('a payment that lands between the check and the terminate: confirmed, and the cancel says it was paid', async () => {
      const o = await order('9876522313');
      payOnTerminate = true;
      try {
        const r = await as(seller).post(`reseller/orders/${o.id}/cancel`).expect(409);
        expect(r.body.error.message).toContain('has just been paid');
      } finally {
        payOnTerminate = false;
      }
      expect((await saved(o.id)).status).toBe('paid');
    });

    it('paying again on an order Cashfree already shows as paid confirms it and shows it paid', async () => {
      const o = await order('9876522271');
      const cfId = pay(o.cashfree.orderId);
      const r = (await as(seller).post(`reseller/orders/${o.id}/pay`).expect(200)).body.data;
      expect(r).toMatchObject({ status: 'paid', utr: cfId, cashfree: null });
    });
  });
});
