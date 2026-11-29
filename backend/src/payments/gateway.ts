import { Injectable, Logger } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { CashfreeAccount, config, YouPiMerchant } from '../config/config';

export interface GatewayOrder {
  orderRef: string;
  /** Public value the client SDK needs (Razorpay key id). Never a secret. */
  publicKey: string;
  /** Hosted checkout page to open (YouPI). */
  checkoutUrl?: string;
  /** Cashfree: the order's payment session for the app's SDK (not a secret) and its environment. */
  paymentSessionId?: string;
  gatewayEnv?: 'sandbox' | 'production';
}

export type VerifyResult =
  | { ok: true; paymentId: string }
  | { ok: false; reason: string; pending?: boolean };

export interface BookingForPayment {
  id: string;
  orderRef: string;
  totalPaise: number;
}

export abstract class PaymentGateway {
  abstract readonly name: string;
  abstract createOrder(bookingId: string, amountPaise: number, info?: { code?: string; description?: string; phone?: string; name?: string; customerId?: string; expiresAt?: Date }): Promise<GatewayOrder>;
  /** Verify the client SDK result against the gateway (server-to-server). */
  abstract verifyClientPayment(b: BookingForPayment, payload: Record<string, unknown>): Promise<VerifyResult>;
  abstract verifyWebhook(rawBody: Buffer, signature: string | undefined): boolean;
  abstract refund(paymentId: string, amountPaise: number): Promise<void>;
}

function hmacHex(secret: string, data: string | Buffer) {
  return createHmac('sha256', secret).update(data).digest('hex');
}

function safeEqualHex(a: string, b: string) {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Razorpay Standard Checkout.
 *  - createOrder: POST /orders (amount in paise, receipt = booking id)
 *  - client returns {razorpay_payment_id, razorpay_order_id, razorpay_signature}
 *  - verify: HMAC_SHA256(order_id|payment_id, key_secret), then fetch the payment
 *    and check status/amount/order, capturing it if only authorized
 *  - webhook: HMAC_SHA256(raw body, webhook secret) in X-Razorpay-Signature
 */
@Injectable()
export class RazorpayGateway extends PaymentGateway {
  readonly name = 'razorpay';
  private readonly log = new Logger('Razorpay');

  /** Another Razorpay account (e.g. the distributor's own, for B2B); default: GatePass's. */
  constructor(private readonly creds?: { keyId: string; keySecret: string; webhookSecret: string }) {
    super();
  }

  private get cfg() {
    const p = config().payment;
    return this.creds
      ? { ...p, razorpayKeyId: this.creds.keyId, razorpayKeySecret: this.creds.keySecret, razorpayWebhookSecret: this.creds.webhookSecret }
      : p;
  }

  get keyId() {
    return this.cfg.razorpayKeyId!;
  }

  private async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const auth = Buffer.from(`${this.cfg.razorpayKeyId}:${this.cfg.razorpayKeySecret}`).toString('base64');
    const res = await fetch(new URL(path, this.cfg.razorpayApiBase), {
      method,
      headers: { authorization: `Basic ${auth}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: { description?: string } };
    if (!res.ok) {
      this.log.error(`${method} ${path} → ${res.status} ${json?.error?.description ?? ''}`);
      // The description goes in the message so callers can tell "already refunded" from a real failure.
      throw new Error(`Razorpay ${res.status}${json?.error?.description ? `: ${json.error.description}` : ''}`);
    }
    return json;
  }

  async createOrder(bookingId: string, amountPaise: number, info: { code?: string; description?: string; notes?: Record<string, string> } = {}): Promise<GatewayOrder> {
    const order = await this.api<{ id: string }>('POST', 'orders', {
      amount: amountPaise,
      currency: 'INR',
      receipt: (info.code ?? bookingId).slice(0, 40),
      notes: info.notes ?? { bookingId },
    });
    return { orderRef: order.id, publicKey: this.cfg.razorpayKeyId! };
  }

  async verifyClientPayment(b: BookingForPayment, p: Record<string, unknown>): Promise<VerifyResult> {
    const paymentId = String(p.razorpay_payment_id ?? '');
    const orderId = String(p.razorpay_order_id ?? '');
    const signature = String(p.razorpay_signature ?? '');
    if (!paymentId || !orderId || !signature) return { ok: false, reason: 'Missing payment details' };
    if (orderId !== b.orderRef) return { ok: false, reason: 'Order mismatch' };
    const expected = hmacHex(this.cfg.razorpayKeySecret!, `${orderId}|${paymentId}`);
    if (!safeEqualHex(expected, signature)) {
      this.log.warn(`Bad payment signature for booking ${b.id}`);
      return { ok: false, reason: 'Invalid payment signature' };
    }
    return this.checkPayment(b, paymentId);
  }

  /** Fetch the payment and confirm it is captured for the exact amount/order. */
  async checkPayment(b: BookingForPayment, paymentId: string): Promise<VerifyResult> {
    let pay = await this.api<{ id: string; status: string; amount: number; currency: string; order_id: string }>(
      'GET', `payments/${encodeURIComponent(paymentId)}`,
    );
    if (pay.order_id !== b.orderRef) return { ok: false, reason: 'Payment is for a different order' };
    if (pay.amount !== b.totalPaise || pay.currency !== 'INR') {
      this.log.warn(`Amount mismatch booking=${b.id} paid=${pay.amount} expected=${b.totalPaise}`);
      return { ok: false, reason: 'Amount mismatch' };
    }
    if (pay.status === 'authorized') {
      pay = await this.api('POST', `payments/${encodeURIComponent(paymentId)}/capture`, {
        amount: b.totalPaise, currency: 'INR',
      });
    }
    if (pay.status !== 'captured') return { ok: false, reason: `Payment ${pay.status}` };
    return { ok: true, paymentId: pay.id };
  }

  verifyWebhook(rawBody: Buffer, signature: string | undefined): boolean {
    if (!signature) return false;
    return safeEqualHex(hmacHex(this.cfg.razorpayWebhookSecret!, rawBody), signature);
  }

  async refund(paymentId: string, amountPaise: number) {
    await this.api('POST', `payments/${encodeURIComponent(paymentId)}/refund`, { amount: amountPaise, speed: 'normal' });
  }
}

/**
 * Development/test gateway. The client's "test mode" screen sends
 * `{ mockResult: 'success' | 'failure' }`. Refused in production by config.
 */
@Injectable()
export class MockGateway extends PaymentGateway {
  readonly name = 'mock';
  async createOrder(bookingId: string): Promise<GatewayOrder> {
    return { orderRef: `mock_order_${bookingId}`, publicKey: 'mock' };
  }
  async verifyClientPayment(b: BookingForPayment, p: Record<string, unknown>): Promise<VerifyResult> {
    if (p.mockResult === 'success') return { ok: true, paymentId: `mock_pay_${b.id}` };
    return { ok: false, reason: 'Payment declined (test mode)' };
  }
  verifyWebhook(): boolean {
    return false;
  }
  async refund() {
    /* nothing to refund in test mode */
  }
}

// ───────────────────────────── YouPI ─────────────────────────────

/** A YouPI payment as its merchant API reports it. */
export interface YouPiPayment {
  paymentId: string;
  orderId: string;
  amountPaise: number;
  status: string; // INITIATED | ACTIVE | QUEUED | PROCESSING | MANUAL_REVIEW | OBSERVED_SUCCESS | RECONCILED | SUCCESS | FAILED | EXPIRED | CANCELLED
  verificationLevel?: number;
  metadata?: Record<string, unknown>;
}

/** What a YouPI status means for us. */
export function youpiOutcome(status: string, accept: 'observed' | 'reconciled'): 'paid' | 'pending' | 'failed' {
  const s = status.toUpperCase();
  if (s === 'RECONCILED') return 'paid';
  if (s === 'OBSERVED_SUCCESS') return accept === 'observed' ? 'paid' : 'pending';
  // Plain SUCCESS comes from YouPI's developer simulator / counter modes, never
  // from a bank alert: only honoured outside production.
  if (s === 'SUCCESS') return config().isProd ? 'pending' : 'paid';
  if (['FAILED', 'EXPIRED', 'CANCELLED'].includes(s)) return 'failed';
  return 'pending';
}

/**
 * Server-side client for one YouPI merchant (self-hosted UPI gateway). The
 * merchant API key never leaves the server; the payer only sees the hosted
 * checkout page (QR + UPI app buttons). YouPI watches the receiving phone's
 * bank SMS/email and reports the payment by a signed webhook.
 */
export class YouPiClient {
  private readonly log = new Logger('YouPI');
  constructor(private readonly m: YouPiMerchant) {}

  private async api<T>(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    const res = await fetch(new URL(path, this.m.apiUrl), {
      method,
      headers: {
        'content-type': 'application/json',
        'x-merchant-id': this.m.merchantId,
        'x-merchant-key': this.m.apiKey,
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
    if (!res.ok) {
      this.log.error(`${method} ${path} → ${res.status} ${json?.code ?? ''} ${json?.error ?? ''}`);
      throw new Error(`YouPI ${res.status}${json?.code ? ` ${json.code}` : ''}`);
    }
    return json;
  }

  async createPayment(p: {
    orderId: string; amountPaise: number; description: string; returnUrl?: string;
    customer?: { name?: string | null; phoneNumber?: string | null }; metadata: Record<string, unknown>;
    /** A new attempt after the last session expired (new idempotency key). */
    attempt?: number;
  }) {
    const r = await this.api<{ paymentId: string; checkoutUrl: string; status: string; queuePosition?: number }>('POST', 'api/v1/payments', {
      orderId: p.orderId,
      amount: (p.amountPaise / 100).toFixed(2),
      currency: 'INR',
      method: 'UPI',
      description: p.description.slice(0, 120),
      ...(p.returnUrl ? { returnUrl: p.returnUrl } : {}),
      customer: { ...(p.customer?.name ? { name: p.customer.name } : {}), ...(p.customer?.phoneNumber ? { phoneNumber: p.customer.phoneNumber } : {}) },
      metadata: p.metadata,
    }, `gatepass-${p.orderId}${p.attempt ? `-${p.attempt}` : ''}`);
    return r;
  }

  async getPayment(id: string): Promise<YouPiPayment> {
    const r = await this.api<{ paymentId: string; orderId: string; amountPaise: string | number; status: string; internalStatus?: string; verificationLevel?: number; metadata?: Record<string, unknown> }>(
      'GET', `api/v1/payments/${encodeURIComponent(id)}`,
    );
    return {
      paymentId: r.paymentId, orderId: r.orderId, amountPaise: Number(r.amountPaise),
      status: r.internalStatus ?? r.status, verificationLevel: r.verificationLevel, metadata: r.metadata,
    };
  }

  async cancel(id: string) {
    await this.api('POST', `api/v1/checkout/${encodeURIComponent(id)}/cancel`, {}).catch(() => undefined);
  }

  /**
   * Webhook check: X-Gateway-Signature-V2 = "sha256=" + HMAC_SHA256(secret, timestamp + "." + body),
   * with the timestamp (ms) no more than 10 minutes old.
   */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>, now = Date.now()): boolean {
    const sig = String(headers['x-gateway-signature-v2'] ?? '');
    const ts = String(headers['x-gateway-timestamp'] ?? '');
    if (!sig.startsWith('sha256=') || !/^\d{10,16}$/.test(ts)) return false;
    if (Math.abs(now - Number(ts)) > 10 * 60_000) return false;
    const expected = hmacHex(this.m.webhookSecret, Buffer.concat([Buffer.from(`${ts}.`), rawBody]));
    return safeEqualHex(expected, sig.slice(7));
  }
}

/**
 * Customer checkout through YouPI: we create a payment session and the app
 * opens its hosted page. Tickets are issued when YouPI reports the payment
 * (signed webhook, or the app asking us to check) for the exact amount.
 */
@Injectable()
export class YouPiGateway extends PaymentGateway {
  readonly name = 'youpi';
  private readonly log = new Logger('YouPI');
  readonly client: YouPiClient;

  constructor() {
    super();
    this.client = new YouPiClient(config().payment.youpi!);
  }

  async createOrder(bookingId: string, amountPaise: number, info: { code?: string; description?: string; phone?: string; name?: string } = {}): Promise<GatewayOrder> {
    const r = await this.client.createPayment({
      orderId: info.code ?? bookingId,
      amountPaise,
      description: info.description ?? 'GatePass tickets',
      returnUrl: config().payment.youpiReturnUrl,
      customer: { name: info.name, phoneNumber: info.phone },
      metadata: { kind: 'booking', bookingId },
    });
    return { orderRef: r.paymentId, publicKey: 'youpi', checkoutUrl: r.checkoutUrl };
  }

  async verifyClientPayment(b: BookingForPayment): Promise<VerifyResult> {
    const p = await this.client.getPayment(b.orderRef);
    if (p.paymentId !== b.orderRef) return { ok: false, reason: 'Payment is for a different order' };
    const outcome = youpiOutcome(p.status, config().payment.youpiAccept);
    if (outcome === 'failed') return { ok: false, reason: `Payment ${p.status.toLowerCase()}` };
    if (p.amountPaise !== b.totalPaise) {
      this.log.warn(`Amount mismatch booking=${b.id} paid=${p.amountPaise} expected=${b.totalPaise}`);
      return { ok: false, reason: 'Amount mismatch' };
    }
    if (outcome === 'pending') return { ok: false, pending: true, reason: 'Waiting for the bank to confirm your UPI payment' };
    return { ok: true, paymentId: `youpi_${p.paymentId}` };
  }

  /** YouPI webhooks come in on their own route (see YouPiWebhookController). */
  verifyWebhook(): boolean {
    return false;
  }

  /** UPI to a bank account has no refund API: the money goes back by a manual UPI transfer. */
  async refund(paymentId: string, amountPaise: number) {
    this.log.error(`MANUAL REFUND NEEDED: ${paymentId} ₹${(amountPaise / 100).toFixed(2)} (YouPI has no refund API)`);
    throw new Error('Manual refund needed');
  }
}

// ───────────────────────────── Cashfree ─────────────────────────────

/** Cashfree PG API version sent on every call (docs: "The current version is 2026-01-01"). */
export const CASHFREE_API_VERSION = '2026-01-01';

/** Cashfree amounts are rupees (up to 2 decimals); ours are paise. */
const cfRupees = (paise: number) => Number((paise / 100).toFixed(2));
const cfPaise = (rupees: unknown) => Math.round(Number(rupees) * 100);

export interface CashfreeOrder {
  order_id: string;
  cf_order_id?: string | number;
  order_status: string; // ACTIVE | PAID | EXPIRED | TERMINATED | TERMINATION_REQUESTED
  order_amount: number;
  order_currency: string;
  payment_session_id?: string;
}

export interface CashfreePayment {
  cf_payment_id: string | number;
  order_id: string;
  payment_status: string; // SUCCESS | NOT_ATTEMPTED | FAILED | USER_DROPPED | VOID | CANCELLED | PENDING
  payment_amount: number;
  payment_currency: string;
  order_amount?: number;
  bank_reference?: string | null;
}

/**
 * The result of checking an order with Cashfree. `paymentId` is Cashfree's cf_payment_id.
 * `pending`: not paid yet but may still be (no attempt yet, or one in flight).
 * `inFlight`: a payment attempt is actually under way (PENDING, or SUCCESS not yet
 * reflected on the order): the order must not be cancelled now.
 */
export type CashfreeCheck =
  | { ok: true; paymentId: string; bankReference: string | null }
  | { ok: false; reason: string; pending?: boolean; inFlight?: boolean };

/** Cashfree's documented minimum order lifetime ("Order and Payment Lifecycle": 5 minutes to 30 days). */
export const CASHFREE_MIN_EXPIRY_MS = 5 * 60_000;
/** Extra minute on top of the minimum, so clock drift between us and Cashfree never trips it. */
const CASHFREE_EXPIRY_MARGIN_MS = 60_000;

/** An order_expiry_time for an order that should close at [until] (never sooner than Cashfree allows). */
export function cashfreeExpiry(until: Date, now = Date.now()) {
  const t = Math.max(until.getTime(), now + CASHFREE_MIN_EXPIRY_MS + CASHFREE_EXPIRY_MARGIN_MS);
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Server-side client for one Cashfree Payments account (PG REST API). The
 * secret key never leaves the server; the app only gets the order's
 * payment_session_id. Webhooks are signed with the same secret key.
 */
export class CashfreeClient {
  private readonly log = new Logger('Cashfree');
  constructor(readonly account: CashfreeAccount, private readonly timeoutMs = 15_000) {}

  /** The same account with a shorter time limit per call (background sweeps must not stall). */
  withTimeout(ms: number) {
    return new CashfreeClient(this.account, ms);
  }

  get env() {
    return this.account.env;
  }

  private async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(new URL(path, this.account.apiBase), {
      method,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-api-version': CASHFREE_API_VERSION,
        'x-client-id': this.account.appId,
        'x-client-secret': this.account.secretKey,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const json = (await res.json().catch(() => ({}))) as T & { message?: string; code?: string };
    if (!res.ok) {
      this.log.error(`${method} ${path} → ${res.status} ${json?.code ?? ''} ${json?.message ?? ''}`);
      const err = new Error(`Cashfree ${res.status}${json?.code ? ` ${json.code}` : ''}${json?.message ? `: ${json.message}` : ''}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return json;
  }

  /**
   * A Cashfree order id from our own code: 3–45 characters of letters, digits,
   * `_` and `-`, unique per create call (a short random tail keeps it unique
   * even if a database is reset against the same Cashfree account).
   */
  static orderIdFor(code: string) {
    const base = code.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36) || 'GP';
    return `${base}-${randomBytes(3).toString('hex')}`;
  }

  async createOrder(p: {
    code: string; amountPaise: number; customerId: string; phone?: string | null; name?: string | null;
    note?: string; notifyUrl?: string; returnUrl?: string; tags?: Record<string, string>;
    /** When the hold ends: the order stops taking payments then (at least Cashfree's 5-minute minimum). */
    expiresAt?: Date | null;
  }) {
    const phone = (p.phone ?? '').replace(/\D/g, '').slice(-10);
    if (!/^\d{10}$/.test(phone)) throw new Error('Cashfree needs the payer’s 10-digit phone number');
    // customer_id: 3–50 characters, alphanumeric only (a UUID without its hyphens).
    const customerId = p.customerId.replace(/[^A-Za-z0-9]/g, '').slice(0, 50).padEnd(3, '0');
    const name = p.name?.trim();
    const note = p.note?.trim().slice(0, 200);
    const meta: Record<string, string> = {};
    // Cashfree only accepts an https notify_url (≤ 250 characters).
    if (p.notifyUrl?.startsWith('https://') && p.notifyUrl.length <= 250) meta.notify_url = p.notifyUrl;
    if (p.returnUrl && p.returnUrl.length <= 250) meta.return_url = p.returnUrl;
    const o = await this.api<CashfreeOrder>('POST', 'orders', {
      order_id: CashfreeClient.orderIdFor(p.code),
      order_amount: cfRupees(p.amountPaise),
      order_currency: 'INR',
      customer_details: {
        customer_id: customerId,
        customer_phone: phone,
        ...(name && name.length >= 3 ? { customer_name: name.slice(0, 100) } : {}),
      },
      ...(Object.keys(meta).length ? { order_meta: meta } : {}),
      ...(p.expiresAt ? { order_expiry_time: cashfreeExpiry(p.expiresAt) } : {}),
      ...(note && note.length >= 3 ? { order_note: note } : {}),
      ...(p.tags ? { order_tags: p.tags } : {}),
    });
    if (!o.order_id || !o.payment_session_id) throw new Error('Cashfree order has no payment session');
    return { orderId: o.order_id, paymentSessionId: o.payment_session_id };
  }

  getOrder(orderId: string) {
    return this.api<CashfreeOrder>('GET', `orders/${encodeURIComponent(orderId)}`);
  }

  getPayments(orderId: string) {
    return this.api<CashfreePayment[]>('GET', `orders/${encodeURIComponent(orderId)}/payments`);
  }

  /** The app's checkout session for an existing order (the same order stays payable). */
  async session(orderId: string) {
    const o = await this.getOrder(orderId);
    return { paymentSessionId: o.payment_session_id ?? null, gatewayEnv: this.env, status: String(o.order_status ?? '').toUpperCase() };
  }

  /**
   * Ends an unpaid order so nobody can pay it any more (Cashfree: PATCH
   * orders/{id} {order_status: TERMINATED}). Returns the order's status
   * afterwards: TERMINATED / TERMINATION_REQUESTED, or EXPIRED if it had
   * already lapsed. Throws if the order is paid or can't be ended now.
   */
  async terminate(orderId: string): Promise<string> {
    try {
      const o = await this.api<CashfreeOrder>('PATCH', `orders/${encodeURIComponent(orderId)}`, { order_status: 'TERMINATED' });
      const status = String(o.order_status ?? '').toUpperCase();
      if (['TERMINATED', 'TERMINATION_REQUESTED', 'EXPIRED'].includes(status)) return status;
      throw new Error(`Cashfree order ${orderId} is ${status}, not terminated`);
    } catch (e) {
      // Already closed (an expired order can't be terminated): that's as good.
      const now = await this.getOrder(orderId).catch(() => null);
      const status = String(now?.order_status ?? '').toUpperCase();
      if (['TERMINATED', 'TERMINATION_REQUESTED', 'EXPIRED'].includes(status)) return status;
      throw e;
    }
  }

  /**
   * Asks Cashfree whether the order is paid in full: order PAID for the exact
   * amount in INR, with a SUCCESS payment. Nothing the app says counts.
   */
  async check(orderId: string, amountPaise: number): Promise<CashfreeCheck> {
    const o = await this.getOrder(orderId);
    if (o.order_id !== orderId) return { ok: false, reason: 'Payment is for a different order' };
    if (cfPaise(o.order_amount) !== amountPaise || (o.order_currency ?? 'INR') !== 'INR') {
      this.log.warn(`Amount mismatch order=${orderId} order_amount=${o.order_amount} expected=${amountPaise / 100}`);
      return { ok: false, reason: 'Amount mismatch' };
    }
    const status = String(o.order_status ?? '').toUpperCase();
    const payments = await this.getPayments(orderId);
    const list = Array.isArray(payments) ? payments : [];
    const paid = list.find((p) => String(p.payment_status).toUpperCase() === 'SUCCESS' && (p.order_id ?? orderId) === orderId);
    const waiting = { ok: false as const, pending: true, inFlight: true, reason: 'Waiting for Cashfree to confirm your payment' };
    if (paid && status !== 'PAID') return waiting;
    if (status === 'PAID' && paid) {
      // payment_amount can include a surcharge Cashfree collects; the order amount is what we asked for.
      const amount = cfPaise(paid.order_amount ?? paid.payment_amount);
      if (amount !== amountPaise || (paid.payment_currency ?? 'INR') !== 'INR') {
        this.log.warn(`Amount mismatch order=${orderId} paid=${paid.payment_amount} expected=${amountPaise / 100}`);
        return { ok: false, reason: 'Amount mismatch' };
      }
      return { ok: true, paymentId: String(paid.cf_payment_id), bankReference: paid.bank_reference ?? null };
    }
    // A payment started before the order lapsed can still succeed afterwards
    // (Cashfree moves EXPIRED → PAID within the transaction time limit).
    if (list.some((p) => String(p.payment_status).toUpperCase() === 'PENDING')) return waiting;
    if (['EXPIRED', 'TERMINATED', 'TERMINATION_REQUESTED'].includes(status)) {
      return { ok: false, reason: `Payment ${status.toLowerCase().replace('_', ' ')}` };
    }
    // Open order, nothing under way: no attempt yet (the buyer may still pay)
    // or only abandoned ones.
    if (!list.length || list.some((p) => String(p.payment_status).toUpperCase() === 'NOT_ATTEMPTED')) {
      return { ok: false, pending: true, reason: 'Waiting for Cashfree to confirm your payment' };
    }
    return { ok: false, reason: 'Payment failed' };
  }

  /**
   * Webhook check (Cashfree docs, "Payloads and Signatures"):
   * x-webhook-signature = Base64(HMAC_SHA256(x-webhook-timestamp + rawBody, secret key)).
   */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean {
    const sig = String(headers['x-webhook-signature'] ?? '');
    const ts = String(headers['x-webhook-timestamp'] ?? '');
    if (!sig || !/^\d{1,16}$/.test(ts)) return false;
    const expected = createHmac('sha256', this.account.secretKey).update(Buffer.concat([Buffer.from(ts), rawBody])).digest('base64');
    return safeEqualHex(expected, sig); // constant-time compare of the two base64 strings
  }

  /**
   * Refunds the order's payment in full. The refund id comes from the payment
   * id, so a retry after a lost answer can never refund twice: Cashfree
   * refuses the repeat and we look the first one up.
   */
  async refund(orderId: string, cfPaymentId: string, amountPaise: number, note = 'GatePass booking not completed') {
    const refundId = `RF${cfPaymentId.replace(/[^A-Za-z0-9]/g, '')}`.slice(0, 40).padEnd(3, '0');
    try {
      const r = await this.api<{ refund_status?: string }>('POST', `orders/${encodeURIComponent(orderId)}/refunds`, {
        refund_amount: cfRupees(amountPaise), refund_id: refundId, refund_note: note.slice(0, 100),
      });
      if (['CANCELLED', 'REJECTED'].includes(String(r.refund_status ?? '').toUpperCase())) throw new Error(`Cashfree refund ${r.refund_status}`);
    } catch (e) {
      if ((e as { status?: number }).status !== 409) throw e;
      // Already asked for: fine unless that refund was turned down.
      const r = await this.api<{ refund_status?: string }>('GET', `orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(refundId)}`);
      if (['CANCELLED', 'REJECTED'].includes(String(r.refund_status ?? '').toUpperCase())) throw new Error(`Cashfree refund ${r.refund_status}`);
    }
  }
}

/** A Cashfree answer that won't change on retry (wrong keys, wrong environment, unknown order). */
export function cashfreePermanentError(e: unknown) {
  const status = (e as { status?: number })?.status;
  return status === 401 || status === 403 || status === 404;
}

/** Our payment id for a Cashfree payment: "<order_id>:<cf_payment_id>" (the refund API needs both). */
export const cashfreePaymentId = (orderId: string, cfPaymentId: string | number) => `${orderId}:${cfPaymentId}`;

/**
 * Customer checkout through Cashfree Payments (PAYMENT_GATEWAY=cashfree): we
 * create an order, the app opens Cashfree's checkout with the order's
 * payment_session_id, and the booking is confirmed only after we fetch the
 * order and its payments from Cashfree (or a signed webhook says so).
 */
@Injectable()
export class CashfreeGateway extends PaymentGateway {
  readonly name = 'cashfree';
  private readonly log = new Logger('Cashfree');
  readonly client: CashfreeClient;

  constructor(account?: CashfreeAccount) {
    super();
    this.client = new CashfreeClient(account ?? config().payment.cashfree!);
  }

  async createOrder(bookingId: string, amountPaise: number, info: { code?: string; description?: string; phone?: string; name?: string; customerId?: string; expiresAt?: Date } = {}): Promise<GatewayOrder> {
    const base = config().publicBaseUrl;
    const o = await this.client.createOrder({
      code: info.code ?? bookingId, amountPaise, customerId: info.customerId ?? bookingId,
      phone: info.phone, name: info.name, note: info.description,
      notifyUrl: `${base}api/payment/cashfree/webhook`, returnUrl: `${base}pay/done`,
      tags: { kind: 'booking', bookingId }, expiresAt: info.expiresAt,
    });
    return { orderRef: o.orderId, publicKey: 'cashfree', paymentSessionId: o.paymentSessionId, gatewayEnv: this.client.env };
  }

  /**
   * The app's payload is never trusted, not even its order id: the booking's
   * own Cashfree order is checked, whatever the app claims.
   */
  async verifyClientPayment(b: BookingForPayment): Promise<VerifyResult> {
    const r = await this.client.check(b.orderRef, b.totalPaise);
    if (!r.ok) return { ok: false, reason: r.reason, pending: r.pending };
    return { ok: true, paymentId: cashfreePaymentId(b.orderRef, r.paymentId) };
  }

  /** Cashfree webhooks come in on their own route (see CashfreeWebhookController). */
  verifyWebhook(): boolean {
    return false;
  }

  async refund(paymentId: string, amountPaise: number) {
    const i = paymentId.lastIndexOf(':');
    if (i <= 0) throw new Error(`Not a Cashfree payment id: ${paymentId}`);
    await this.client.refund(paymentId.slice(0, i), paymentId.slice(i + 1), amountPaise);
    this.log.log(`Refund requested for ${paymentId}`);
  }
}

/** Gateways with a refund API: a failed refund is retried by BookingService.retryRefunds. */
export const REFUND_RETRIED = ['razorpay', 'cashfree'] as const;

/**
 * Every gateway this server can still talk to, by the name stored on a
 * booking (`booking.gateway`). A booking is verified, confirmed and refunded
 * through the gateway it was made with, not whatever PAYMENT_GATEWAY says
 * today, as long as that gateway's credentials are still set. The mock
 * gateway is only ever the current one (it is refused in production).
 */
export class GatewayRegistry {
  private readonly cache = new Map<string, PaymentGateway | null>();
  constructor(readonly current: PaymentGateway) {
    this.cache.set(current.name, current);
  }

  get(name: string | null | undefined): PaymentGateway | null {
    if (!name) return null;
    if (this.cache.has(name)) return this.cache.get(name)!;
    const p = config().payment;
    let g: PaymentGateway | null = null;
    if (name === 'razorpay' && p.razorpayKeyId && p.razorpayKeySecret && p.razorpayWebhookSecret) g = new RazorpayGateway();
    else if (name === 'cashfree' && p.cashfree) g = new CashfreeGateway(p.cashfree);
    else if (name === 'youpi' && p.youpi) g = new YouPiGateway();
    this.cache.set(name, g);
    return g;
  }

  /** Gateways with a refund API whose credentials are set (refunds can be retried through them). */
  refundable(): string[] {
    return REFUND_RETRIED.filter((n) => this.get(n) != null);
  }
}

export function createGateway(): PaymentGateway {
  const g = config().payment.gateway;
  if (g === 'razorpay') return new RazorpayGateway();
  if (g === 'youpi') return new YouPiGateway();
  if (g === 'cashfree') return new CashfreeGateway();
  return new MockGateway();
}
