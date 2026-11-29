import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import { BookingService, currentPrice } from '../booking/booking.service';
import { ApiError } from '../common/api-error';
import { config } from '../config/config';
import {
  B2bOrder, B2bOrderStatus, DistributorPrice, DistributorPriceChange, DistributorProfile, EventEntity, PaymentEvent, Reseller, Tier, User, UserRole,
} from '../db/entities';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { notify } from '../notifications/notify';
import { effectiveFee, SettingsService } from '../settings/settings.service';
import { CashfreeClient, cashfreePermanentError, RazorpayGateway, YouPiClient, youpiOutcome } from '../payments/gateway';
import { boundedEach, IN_FLIGHT_CAP_MS, SWEEP_LOCK, withSweepLock } from '../payments/sweep';
import { commercialOf } from '../organiser/settlement';

/** What the seller's app needs to open Cashfree's checkout for an order. */
export interface CashfreeView { orderId: string; paymentSessionId: string; environment: 'sandbox' | 'production' }

export interface Recipient { phone: string; name?: string | null; email?: string | null; qty: number; salePricePaise?: number | null }

const PHONE = /^[6-9]\d{9}$/;
const orderCode = () => `B2B-${randomBytes(4).toString('hex').toUpperCase()}`;
const pct = (amount: number, p: number) => Math.round((amount * p) / 100);

/**
 * The B2B channel. An organiser opens an event to B2B and sets a rate per
 * ticket type (e.g. ₹750). The distributor sets what sellers pay (e.g. ₹850,
 * changeable any time; per seller if needed). A seller orders, pays the
 * distributor's own UPI, and the distributor confirms; tickets then go to
 * whichever phone numbers the seller gave. Trusted sellers get tickets first
 * and pay after. Money never passes through GatePass; this records who owes whom.
 */
@Injectable()
export class B2bService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('B2B');
  private timer?: NodeJS.Timeout;
  private youpiDistributorId: string | null | undefined;
  private phoneIds = new Map<string, string>();
  readonly youpiClient = config().payment.youpiB2b ? new YouPiClient(config().payment.youpiB2b!) : null;
  /** The main distributor's own Razorpay account (RAZORPAY_B2B_*). */
  readonly razorpay = config().payment.razorpayB2b ? new RazorpayGateway(config().payment.razorpayB2b!) : null;
  /** The main distributor's own Cashfree account (CASHFREE_B2B_*). */
  readonly cashfree = config().payment.cashfreeB2b ? new CashfreeClient(config().payment.cashfreeB2b!) : null;

  constructor(private readonly ds: DataSource, private readonly booking: BookingService, private readonly settings: SettingsService) {}

  onModuleInit() {
    if (config().sweeperEnabled) {
      this.timer = setInterval(() => void this.expireDue().catch((e) => this.log.error(e)), 60_000);
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * The distributor whose UPI is watched by YouPI (YOUPI_B2B_*): their
   * sellers pay through YouPI's checkout and orders confirm themselves.
   */
  /** User id behind a configured phone number (cached once found). */
  private async idForPhone(phone: string) {
    const known = this.phoneIds.get(phone);
    if (known) return known;
    const u = await this.ds.getRepository(User).findOne({ where: { phone, deletedAt: IsNull() }, select: ['id'] });
    if (u) this.phoneIds.set(phone, u.id);
    return u?.id ?? null;
  }

  /** Razorpay when this distributor's own account is set up (RAZORPAY_B2B_*). */
  async razorpayFor(distributorId: string): Promise<RazorpayGateway | null> {
    const c = config().payment.razorpayB2b;
    if (!c || !this.razorpay) return null;
    return (await this.idForPhone(c.distributorPhone)) === distributorId ? this.razorpay : null;
  }

  /** Cashfree when this distributor's own account is set up (CASHFREE_B2B_*). */
  async cashfreeFor(distributorId: string): Promise<CashfreeClient | null> {
    const c = config().payment.cashfreeB2b;
    if (!c || !this.cashfree) return null;
    return (await this.idForPhone(c.distributorPhone)) === distributorId ? this.cashfree : null;
  }

  async youpiFor(distributorId: string): Promise<YouPiClient | null> {
    const b2b = config().payment.youpiB2b;
    if (!b2b || !this.youpiClient) return null;
    if (this.youpiDistributorId === undefined) {
      const u = await this.ds.getRepository(User).findOne({ where: { phone: b2b.distributorPhone, deletedAt: IsNull() }, select: ['id'] });
      if (u) this.youpiDistributorId = u.id; // until then, look again next time
      else return null;
    }
    return this.youpiDistributorId === distributorId ? this.youpiClient : null;
  }

  /** The booking fee B2B sellers pay for this event (null: not charged). */
  async b2bFeeFor(e: EventEntity): Promise<{ type: 'percentage' | 'fixed_per_ticket'; value: number } | null> {
    const f = effectiveFee(e, await this.settings.fees());
    return f.b2b && f.value > 0 ? { type: f.type, value: f.value } : null;
  }

  static feeOn(fee: { type: 'percentage' | 'fixed_per_ticket'; value: number } | null, subtotalPaise: number, qty: number) {
    if (!fee) return 0;
    return fee.type === 'percentage' ? Math.round((subtotalPaise * fee.value) / 100) : fee.value * qty;
  }

  // ───────────── prices ─────────────

  /** What this seller pays the distributor for a ticket type: their own price, else the default. */
  async priceFor(m: EntityManager, distributorId: string, tierId: string, resellerId: string): Promise<number | null> {
    const rows = await m.findBy(DistributorPrice, { distributorId, tierId, resellerKey: In([resellerId, '*']) });
    return (rows.find((r) => r.resellerKey === resellerId) ?? rows.find((r) => r.resellerKey === '*'))?.pricePaise ?? null;
  }

  /** Sets (or with null clears) a price; every change is logged. New prices apply to new orders only. */
  async setPrice(distributorId: string, tierId: string, resellerId: string | null, pricePaise: number | null) {
    return this.ds.transaction(async (m) => {
      const tier = await m.findOneBy(Tier, { id: tierId });
      if (!tier || tier.b2bPricePaise == null) throw new ApiError('VALIDATION_ERROR', 'This ticket type isn’t open to B2B');
      if (pricePaise != null && pricePaise > tier.pricePaise) throw new ApiError('VALIDATION_ERROR', 'Seller price can’t be above the ticket price');
      if (resellerId && !(await m.exists(Reseller, { where: { userId: resellerId, distributorId } }))) throw new ApiError('NOT_FOUND', 'Seller not found');
      const key = resellerId ?? '*';
      const prev = await m.findOneBy(DistributorPrice, { distributorId, tierId, resellerKey: key });
      const oldPaise = prev?.pricePaise ?? null;
      if (oldPaise === pricePaise) return { tierId, resellerId, pricePaise };
      if (pricePaise == null) {
        if (prev) await m.delete(DistributorPrice, { id: prev.id });
      } else if (prev) {
        prev.pricePaise = pricePaise;
        await m.save(prev);
      } else {
        await m.save(m.create(DistributorPrice, { distributorId, tierId, resellerId, resellerKey: key, pricePaise }));
      }
      await m.insert(DistributorPriceChange, { distributorId, tierId, resellerId, oldPaise, newPaise: pricePaise });
      return { tierId, resellerId, pricePaise };
    });
  }

  /** Live B2B-enabled events with the tiers open to B2B and everything the distributor needs per tier. */
  async distributorEvents(distributorId: string) {
    const events = await this.ds.getRepository(EventEntity).createQueryBuilder('e')
      .where('e."b2bEnabled" = true AND e.status = :s AND (e."startDate" IS NULL OR e."startDate" > now() - interval \'1 day\')', { s: 'live' })
      .orderBy('e."startDate"', 'ASC').take(100).getMany();
    if (!events.length) return { items: [] };
    const tiers = await this.ds.getRepository(Tier).find({ where: { eventId: In(events.map((e) => e.id)) }, order: { sortOrder: 'ASC', pricePaise: 'ASC' } });
    const prices = await this.ds.getRepository(DistributorPrice).findBy({ distributorId, tierId: In(tiers.map((t) => t.id)) });
    const fees = new Map(await Promise.all(events.map(async (e) => [e.id, await this.b2bFeeFor(e)] as const)));
    return {
      items: events.map((e) => ({
        id: e.id, title: e.title, venueName: e.venueName, startDate: e.startDate?.toISOString() ?? null, b2bPct: commercialOf(e).b2bPct,
        /** Booking fee sellers pay on top (% or paise per ticket); null = none. */
        sellerFee: fees.get(e.id) ?? null,
        tiers: tiers.filter((t) => t.eventId === e.id && t.b2bPricePaise != null).map((t) => ({
          ...this.tierStock(t),
          defaultPricePaise: prices.find((p) => p.tierId === t.id && p.resellerKey === '*')?.pricePaise ?? null,
          sellerPrices: prices.filter((p) => p.tierId === t.id && p.resellerKey !== '*').map((p) => ({ resellerId: p.resellerId, pricePaise: p.pricePaise })),
        })),
      })),
    };
  }

  private tierStock(t: Tier) {
    const free = Math.max(0, t.quantity - t.sold - t.reserved);
    const quotaLeft = t.b2bQuota == null ? free : Math.max(0, t.b2bQuota - t.b2bSold);
    return {
      tierId: t.id, name: t.name, listPricePaise: currentPrice(t).pricePaise, b2bRatePaise: t.b2bPricePaise!,
      b2bQuota: t.b2bQuota, b2bSold: t.b2bSold, available: t.isActive ? Math.min(free, quotaLeft) : 0,
    };
  }

  // ───────────── sellers ─────────────

  /**
   * Tickets go out only after the money has arrived (owner decision, docs/09
   * #20): no seller is issued tickets on credit, and nothing is confirmed by
   * hand when a gateway is set up. The one exception is the distributor's own
   * seller account ("Sell Tickets Yourself"): they would be paying
   * themselves, so their orders issue at once and count as paid.
   */
  static issuesBeforePayment(seller: Pick<Reseller, 'userId' | 'distributorId'>) {
    return seller.userId === seller.distributorId;
  }

  async addSeller(distributorId: string, phone: string, name: string | null) {
    return this.ds.transaction(async (m) => {
      let u = await m.findOne(User, { where: { phone, deletedAt: IsNull() } });
      if (!u) u = await m.save(m.create(User, { phone, name }));
      const existing = await m.findOneBy(Reseller, { userId: u.id });
      if (existing && existing.distributorId !== distributorId) throw new ApiError('CONFLICT', 'This number already sells for another distributor');
      if (!u.extraRoles.includes('reseller') && u.role !== 'reseller') {
        u.extraRoles = [...u.extraRoles, 'reseller' as UserRole];
        await m.save(u);
      }
      const r = await m.save(m.create(Reseller, { ...(existing ?? {}), userId: u.id, distributorId, displayName: name ?? existing?.displayName ?? u.name, trusted: u.id === distributorId, active: true }));
      return this.sellerView(r, u);
    });
  }

  sellerView(r: Reseller, u?: User | null) {
    return { userId: r.userId, name: r.displayName ?? u?.name ?? null, phone: u?.phone ?? null, trusted: B2bService.issuesBeforePayment(r), active: r.active, since: r.createdAt?.toISOString() ?? null };
  }

  /** The seller account behind a request, active and with its distributor. */
  async sellerOf(m: EntityManager, userId: string) {
    const r = await m.findOneBy(Reseller, { userId });
    if (!r || !r.active) throw new ApiError('FORBIDDEN', 'Your seller account isn’t active. Contact your distributor.');
    return r;
  }

  /** What a seller can buy right now, at their price, plus where to pay. */
  async sellerEvents(userId: string) {
    const m = this.ds.manager;
    const seller = await this.sellerOf(m, userId);
    const d = await this.distributorEvents(seller.distributorId);
    const prices = await m.findBy(DistributorPrice, { distributorId: seller.distributorId, resellerKey: In([userId, '*']) });
    const profile = await m.findOneBy(DistributorProfile, { userId: seller.distributorId });
    const priceOf = (tierId: string) =>
      (prices.find((p) => p.tierId === tierId && p.resellerKey === userId) ?? prices.find((p) => p.tierId === tierId && p.resellerKey === '*'))?.pricePaise ?? null;
    return {
      payTo: { upiId: profile?.upiId ?? null, payeeName: profile?.payeeName ?? null },
      trusted: B2bService.issuesBeforePayment(seller),
      items: d.items
        .map((e) => ({
          id: e.id, title: e.title, venueName: e.venueName, startDate: e.startDate,
          /** Booking fee added to their orders (% or paise per ticket); null = none. */
          fee: e.sellerFee,
          // Sellers see only their own price and the customer price, never the organiser's rate.
          tiers: e.tiers.filter((t) => priceOf(t.tierId) != null).map((t) => ({
            tierId: t.tierId, name: t.name, listPricePaise: t.listPricePaise, yourPricePaise: priceOf(t.tierId)!, available: t.available,
          })),
        }))
        .filter((e) => e.tiers.length),
    };
  }

  // ───────────── orders ─────────────

  async createOrder(userId: string, dto: { tierId: string; quantity: number; recipients: Recipient[] }) {
    const made = await this.ds.transaction(async (m) => {
      const seller = await this.sellerOf(m, userId);
      const own = B2bService.issuesBeforePayment(seller);
      const tier = await m.createQueryBuilder(Tier, 't').setLock('pessimistic_write').where('t.id = :id', { id: dto.tierId }).getOne();
      if (!tier || tier.b2bPricePaise == null) throw new ApiError('VALIDATION_ERROR', 'This ticket type isn’t available to B2B sellers');
      const event = await m.findOneByOrFail(EventEntity, { id: tier.eventId });
      if (!event.b2bEnabled || event.status !== 'live') throw new ApiError('VALIDATION_ERROR', 'This event isn’t open to B2B selling right now');
      const unit = await this.priceFor(m, seller.distributorId, tier.id, userId);
      if (unit == null) throw new ApiError('VALIDATION_ERROR', 'Your distributor hasn’t priced this ticket yet');
      const list = currentPrice(tier).pricePaise;
      const recipients = this.cleanRecipients(dto.recipients, dto.quantity, list);
      const stock = this.tierStock(tier);
      if (dto.quantity > stock.available) {
        throw new ApiError('SOLD_OUT', stock.available > 0 ? `Only ${stock.available} ${tier.name} left for B2B` : `${tier.name} is sold out for B2B`);
      }
      // Hold the tickets while the seller pays.
      await m.createQueryBuilder().update(Tier).set({ reserved: () => `"reserved" + ${dto.quantity}`, b2bSold: () => `"b2bSold" + ${dto.quantity}` })
        .where('id = :id', { id: tier.id }).execute();
      const profile = await m.findOneBy(DistributorProfile, { userId: seller.distributorId });
      const holdMin = profile?.holdMinutes ?? 30;
      // Booking fee on top, when the event charges B2B sellers (admin switch).
      const feePaise = B2bService.feeOn(await this.b2bFeeFor(event), unit * dto.quantity, dto.quantity);
      let order = await m.save(m.create(B2bOrder, {
        code: orderCode(), distributorId: seller.distributorId, resellerId: userId, eventId: event.id, tierId: tier.id, quantity: dto.quantity,
        unitPricePaise: unit, b2bRatePaise: tier.b2bPricePaise, b2bPct: commercialOf(event).b2bPct, listPricePaise: list,
        totalPaise: unit * dto.quantity + feePaise, feePaise, recipients, status: 'awaiting_payment', utr: null, bookingIds: [],
        issuedAt: null, paidAt: null, expiresAt: own ? null : new Date(Date.now() + holdMin * 60_000),
      }));
      if (own) {
        // The distributor selling directly: there is nobody to collect from in
        // the app, so the order is complete at once (nothing to mark by hand).
        order = await this.issue(m, order, event, tier, 'paid');
      }
      const who = seller.displayName ?? 'A seller';
      await notify(m, seller.distributorId, 'booking', own ? 'Tickets issued' : 'New B2B order',
        `${who}: ${dto.quantity} × ${tier.name} for ${event.title} · ${this.rupees(order.totalPaise)} (${order.code})`, { eventId: event.id });
      return { order, event, tier, profile, sellerName: who };
    });
    let { order } = made;
    // Distributor on Cashfree, Razorpay or YouPI: the payment confirms itself, no UTR.
    // With both Cashfree and Razorpay set up for the same distributor, new orders
    // go to Cashfree (the newer setting); orders already made keep their gateway.
    const cf = order.status === 'awaiting_payment' ? await this.cashfreeFor(order.distributorId) : null;
    const rzp = order.status === 'awaiting_payment' && !cf ? await this.razorpayFor(order.distributorId) : null;
    const youpi = order.status === 'awaiting_payment' && !rzp && !cf ? await this.youpiFor(order.distributorId) : null;
    let cashfreeSession: CashfreeView | null = null;
    if (cf) {
      try {
        const sellerUser = await this.ds.getRepository(User).findOne({ where: { id: userId }, select: ['id', 'phone', 'name'] });
        const r = await cf.createOrder({
          code: order.code, amountPaise: order.totalPaise, customerId: userId, phone: sellerUser?.phone, name: made.sellerName,
          note: `${made.event.title} · ${order.quantity} × ${made.tier.name} · ${order.code}`,
          notifyUrl: `${config().publicBaseUrl}api/payment/cashfree/b2b-webhook`, returnUrl: `${config().publicBaseUrl}pay/done`,
          tags: { kind: 'b2b', orderId: order.id, code: order.code },
          // Stops taking payments when the hold ends (at least Cashfree's 5-minute minimum).
          expiresAt: order.expiresAt,
        });
        await this.ds.getRepository(B2bOrder).update({ id: order.id }, { gateway: 'cashfree', gatewayRef: r.orderId });
        order = Object.assign(order, { gateway: 'cashfree' as const, gatewayRef: r.orderId });
        cashfreeSession = { orderId: r.orderId, paymentSessionId: r.paymentSessionId, environment: cf.env };
      } catch (e) {
        // Cashfree down: the seller can still pay the UPI ID and enter the UTR.
        this.log.warn(`Cashfree order for ${order.code} failed: ${(e as Error).message}`);
      }
    }
    if (rzp) {
      try {
        const r = await rzp.createOrder(order.id, order.totalPaise, { code: order.code, notes: { kind: 'b2b', orderId: order.id, code: order.code } });
        await this.ds.getRepository(B2bOrder).update({ id: order.id }, { gateway: 'razorpay', gatewayRef: r.orderRef });
        order = Object.assign(order, { gateway: 'razorpay' as const, gatewayRef: r.orderRef });
      } catch (e) {
        // Razorpay down: the seller can still pay the UPI ID and enter the UTR.
        this.log.warn(`Razorpay order for ${order.code} failed: ${(e as Error).message}`);
      }
    }
    if (youpi) {
      try {
        const sellerUser = await this.ds.getRepository(User).findOne({ where: { id: userId }, select: ['id', 'phone', 'name'] });
        const p = await youpi.createPayment({
          orderId: order.code, amountPaise: order.totalPaise,
          description: `${made.event.title} · ${order.quantity} × ${made.tier.name} · ${order.code}`,
          customer: { name: made.sellerName, phoneNumber: sellerUser?.phone },
          metadata: { kind: 'b2b', orderId: order.id },
        });
        await this.ds.getRepository(B2bOrder).update({ id: order.id }, { gateway: 'youpi', gatewayRef: p.paymentId, checkoutUrl: p.checkoutUrl });
        order = Object.assign(order, { gateway: 'youpi' as const, gatewayRef: p.paymentId, checkoutUrl: p.checkoutUrl });
      } catch (e) {
        // YouPI down: the seller can still pay the UPI ID and enter the UTR.
        this.log.warn(`YouPI session for ${order.code} failed: ${(e as Error).message}`);
      }
    }
    return this.orderView(order, made.event, made.tier, made.profile, cashfreeSession);
  }

  /** The money for [o] has arrived: issue the tickets and tell the distributor (only if this call issued them). */
  private async settle(o: B2bOrder, utr?: string | null) {
    if (utr && !o.utr) await this.ds.getRepository(B2bOrder).update({ id: o.id }, { utr });
    const r = await this.confirmOrder(o.distributorId, o.id);
    if (r.changed) {
      await this.ds.transaction((m) => notify(m, o.distributorId, 'booking', 'Payment received',
        `Order ${o.code}: ${this.rupees(o.totalPaise)} received${utr ? ` (ref ${utr})` : ''}. Tickets sent automatically.`, { eventId: o.eventId }));
    }
    return o;
  }

  /** Statuses after which an order can never issue tickets again (closed, or its payment returned). */
  static readonly CLOSED: B2bOrderStatus[] = ['cancelled', 'refunded', 'refund_due'];

  /**
   * A gateway payment on the main distributor's own account (Razorpay,
   * Cashfree or YouPI: signed webhook, or the seller's app asking). It can only
   * settle an order made through that gateway for that distributor, whatever
   * a signed body says. A payment that lands after the order was cancelled,
   * after its payment was already returned, or after it expired and its
   * tickets sold, is returned (once per payment) and both sides are told.
   * [utr] is what is stored as the payment reference (default: [paymentId]).
   */
  async confirmGatewayPayment(gateway: 'razorpay' | 'cashfree' | 'youpi', gatewayRef: string, amountPaise: number, paymentId: string, utr: string | null = paymentId) {
    const p = config().payment;
    const c = gateway === 'cashfree' ? p.cashfreeB2b : gateway === 'razorpay' ? p.razorpayB2b : p.youpiB2b;
    const distributorId = c ? await this.idForPhone(c.distributorPhone) : null;
    const repo = this.ds.getRepository(B2bOrder);
    const o = !distributorId ? null : await repo.findOne({
      // YouPI orders from before the gateway column existed have it empty.
      where: gateway === 'youpi'
        ? [{ gatewayRef, gateway: 'youpi', distributorId }, { gatewayRef, gateway: IsNull(), distributorId }]
        : { gatewayRef, gateway, distributorId },
    });
    if (!o) {
      this.log.warn(`${gateway} payment for ${gatewayRef} matches no ${gateway} B2B order of the configured distributor`);
      return null;
    }
    if (amountPaise !== o.totalPaise) {
      this.log.error(`${gateway} amount mismatch order=${o.code} paid=${amountPaise} expected=${o.totalPaise}`);
      return null;
    }
    if (o.status === 'paid') return o;
    if (B2bService.CLOSED.includes(o.status)) return this.returnLatePayment(o, gateway, paymentId, o.status === 'cancelled' ? 'cancelled' : 'closed');
    try {
      return await this.settle(o, utr);
    } catch (e) {
      if (!(e instanceof ApiError) || !['SOLD_OUT', 'CONFLICT'].includes(e.code)) throw e;
      // Cancelled at the same moment, or sold out after the hold lapsed: the money goes back.
      const now = await repo.findOneByOrFail({ id: o.id });
      if (now.status === 'paid') return now;
      if (B2bService.CLOSED.includes(now.status)) return this.returnLatePayment(now, gateway, paymentId, now.status === 'cancelled' ? 'cancelled' : 'closed');
      if (now.status === 'expired' && e.code === 'SOLD_OUT') return this.returnLatePayment(now, gateway, paymentId, 'sold_out');
      throw e;
    }
  }

  /**
   * Returns a seller's payment that arrived when the order could no longer be
   * filled (GatePass gives no refunds otherwise). Once per payment; the order
   * becomes final first ('refund_due'), so nothing can issue tickets for this
   * money afterwards, then 'refunded' once the gateway has taken the return.
   * YouPI has no refund API, and a failed call can't be retried here: the
   * distributor is told to return it by hand.
   */
  private async returnLatePayment(o: B2bOrder, gateway: 'razorpay' | 'cashfree' | 'youpi', paymentId: string, why: 'cancelled' | 'sold_out' | 'closed') {
    const repo = this.ds.getRepository(B2bOrder);
    const marker = `b2b-late-refund:${o.id}:${paymentId}`;
    const first = await this.ds.createQueryBuilder().insert().into(PaymentEvent)
      .values({ id: marker, type: `${gateway}_b2b.late_refund`, payload: { orderId: o.id, code: o.code, paymentId, amountPaise: o.totalPaise, why } } as QueryDeepPartialEntity<PaymentEvent>)
      .orIgnore().returning('id').execute();
    if (!(first.raw as unknown[]).length) return repo.findOneByOrFail({ id: o.id });
    // Make the order final before any money moves: it can never be confirmed again.
    const claimed = await repo.createQueryBuilder().update(B2bOrder).set({ status: 'refund_due', expiresAt: null })
      .where('id = :id AND status IN (:...from)', { id: o.id, from: ['cancelled', 'expired'] }).execute();
    const now = await repo.findOneByOrFail({ id: o.id });
    if (!claimed.affected && !['refund_due', 'refunded'].includes(now.status)) {
      // It was filled meanwhile (tickets issued): this payment paid for it.
      await this.ds.getRepository(PaymentEvent).delete({ id: marker }).catch(() => undefined);
      return now;
    }
    const name = gateway === 'cashfree' ? 'Cashfree' : gateway === 'razorpay' ? 'Razorpay' : 'YouPI';
    const reason = why === 'cancelled' ? 'after the order was cancelled'
      : why === 'sold_out' ? 'after the order had expired and its tickets were sold' : 'after the order had closed';
    let failure: string | null = null;
    try {
      if (gateway === 'cashfree') {
        if (!this.cashfree) throw new Error('Cashfree B2B is not set up');
        await this.cashfree.refund(o.gatewayRef!, paymentId, o.totalPaise, `GatePass order ${o.code} could not be filled`);
      } else if (gateway === 'razorpay') {
        if (!this.razorpay) throw new Error('Razorpay B2B is not set up');
        await this.razorpay.refund(paymentId, o.totalPaise).catch((e: Error) => {
          if (!/fully refunded|already.*refund/i.test(e.message)) throw e; // returned before
        });
      } else {
        throw new Error('YouPI has no refund API');
      }
    } catch (e) {
      failure = (e as Error).message || 'refund failed';
      this.log.error(`B2B PAYMENT TO RETURN order=${o.code} payment=${paymentId}: ${failure}`);
    }
    if (failure) await repo.update({ id: o.id }, { status: 'refund_due' });
    else await repo.update({ id: o.id, status: 'refund_due' }, { status: claimed.affected ? 'refunded' : now.status });
    const amount = this.rupees(o.totalPaise);
    const byHand = gateway === 'youpi' ? 'Send it back to the seller by UPI.' : `Return it to the seller from your ${name} dashboard.`;
    await this.ds.transaction(async (m) => {
      if (failure) {
        await notify(m, o.distributorId, 'booking', 'Payment to return by hand',
          `Order ${o.code}: ${amount} (${name} payment ${paymentId}) arrived ${reason}, so no tickets were sent${gateway === 'youpi' ? '' : ', and the automatic return didn’t go through'}. ${byHand}`, { eventId: o.eventId });
        await notify(m, o.resellerId, 'booking', 'Your money is being returned',
          `Your payment of ${amount} for order ${o.code} arrived ${reason}, so no tickets were sent. Your distributor will return it to you.`, { eventId: o.eventId });
      } else {
        await notify(m, o.distributorId, 'booking', 'Late payment returned',
          `Order ${o.code}: ${amount} arrived ${reason}, so no tickets were sent. It has been returned to the seller through ${name}.`, { eventId: o.eventId });
        await notify(m, o.resellerId, 'booking', 'Your payment was returned',
          `Your payment of ${amount} for order ${o.code} arrived ${reason}, so no tickets were sent. It has been returned to the account you paid from.`, { eventId: o.eventId });
      }
    });
    return repo.findOneByOrFail({ id: o.id });
  }

  /**
   * Before a Cashfree order is cancelled or expired here: ask Cashfree.
   * Paid → confirm it instead ('paid'). A payment still going through →
   * leave it ('busy'). Otherwise end the order at Cashfree so nobody can pay
   * it any more ('closed'). A permanent Cashfree error (keys or environment
   * changed, order unknown) or no Cashfree set up counts as 'closed': a
   * payment that still lands later is returned. Throws if Cashfree can't be reached.
   */
  private async closeCashfreeOrder(o: B2bOrder, timeoutMs = 15_000): Promise<'paid' | 'busy' | 'closed'> {
    const base = await this.cashfreeFor(o.distributorId);
    if (!base || !o.gatewayRef) return 'closed';
    const cf = base.withTimeout(timeoutMs);
    const settle = async () => {
      const r = await cf.check(o.gatewayRef!, o.totalPaise);
      if (r.ok) {
        await this.confirmGatewayPayment('cashfree', o.gatewayRef!, o.totalPaise, r.paymentId);
        return 'paid' as const;
      }
      return r.inFlight ? 'busy' as const : null;
    };
    try {
      const first = await settle();
      if (first) return first;
      try {
        await cf.terminate(o.gatewayRef);
        return 'closed';
      } catch (e) {
        if (cashfreePermanentError(e)) return 'closed';
        // Paid (or a payment started) between the check and the terminate?
        const again = await settle();
        if (again) return again;
        throw e;
      }
    } catch (e) {
      if (cashfreePermanentError(e)) return 'closed';
      throw e;
    }
  }

  /** Pretend payments (test servers only): the server has no real gateway, so a seller's "payment" is a tap. */
  private pretendPay(o: Pick<B2bOrder, 'gatewayRef' | 'status'>) {
    return config().payment.gateway === 'mock' && !o.gatewayRef && ['awaiting_payment', 'payment_submitted'].includes(o.status);
  }

  /**
   * Test servers only (`PAYMENT_GATEWAY=mock`, which production refuses): the
   * seller taps Pay and the order is treated as paid, exactly as a Razorpay
   * payment would be: tickets go out, the distributor is told. No one has to
   * confirm anything by hand while the real gateway isn't set up yet.
   */
  async testPay(userId: string, orderId: string) {
    const o = await this.ds.getRepository(B2bOrder).findOneBy({ id: orderId, resellerId: userId });
    if (!o) throw new ApiError('NOT_FOUND', 'Order not found');
    if (o.status === 'paid') return this.checkPayment(userId, orderId);
    if (!this.pretendPay(o)) throw new ApiError('VALIDATION_ERROR', 'Test payments are not available for this order');
    await this.confirm(o.distributorId, o.id);
    await this.ds.transaction((m) => notify(m, o.distributorId, 'booking', 'Payment received',
      `Order ${o.code}: ${this.rupees(o.totalPaise)} received (test payment). Tickets sent automatically.`, { eventId: o.eventId }));
    return this.checkPayment(userId, orderId);
  }

  /**
   * The seller opens the payment page: reuse the live YouPI session, or start
   * a fresh one if the last one lapsed (YouPI gives each payer 5 minutes).
   */
  async paySession(userId: string, orderId: string) {
    const o = await this.ds.getRepository(B2bOrder).findOneBy({ id: orderId, resellerId: userId });
    if (!o) throw new ApiError('NOT_FOUND', 'Order not found');
    if (o.gateway === 'razorpay') return this.checkPayment(userId, orderId); // the same Razorpay order stays payable
    if (o.gateway === 'cashfree') {
      // The same Cashfree order stays payable: hand the app its checkout session.
      const cf = o.gatewayRef ? await this.cashfreeFor(o.distributorId) : null;
      if (!cf) throw new ApiError('VALIDATION_ERROR', 'This order isn’t paid through Cashfree');
      let session: CashfreeView | null = null;
      if (['awaiting_payment', 'payment_submitted'].includes(o.status)) {
        const s = await cf.session(o.gatewayRef!).catch((e: Error) => {
          this.log.warn(`Cashfree session for ${o.code} failed: ${e.message}`);
          return null;
        });
        // Paid already (the webhook hasn't arrived yet): confirm it and show the paid order.
        if (s?.status === 'PAID') return this.confirmCashfree(userId, orderId);
        if (!s?.paymentSessionId) throw new ApiError('SERVER_ERROR', 'Couldn’t open the payment page. Try again in a moment.');
        session = { orderId: o.gatewayRef!, paymentSessionId: s.paymentSessionId, environment: cf.env };
      }
      const profile = await this.ds.getRepository(DistributorProfile).findOneBy({ userId: o.distributorId });
      return this.orderView(o, null, null, profile, session);
    }
    const youpi = await this.youpiFor(o.distributorId);
    if (youpi && ['awaiting_payment', 'payment_submitted'].includes(o.status)) {
      const last = o.gatewayRef ? await youpi.getPayment(o.gatewayRef).catch(() => null) : null;
      const outcome = last ? youpiOutcome(last.status, config().payment.youpiAccept) : 'failed';
      if (outcome === 'paid') return this.checkPayment(userId, orderId);
      if (outcome === 'failed') {
        const p = await youpi.createPayment({
          orderId: o.code, amountPaise: o.totalPaise, description: `GatePass B2B · ${o.quantity} tickets · ${o.code}`,
          metadata: { kind: 'b2b', orderId: o.id }, attempt: Date.now(),
        });
        await this.ds.getRepository(B2bOrder).update({ id: o.id }, { gatewayRef: p.paymentId, checkoutUrl: p.checkoutUrl });
      }
    }
    const fresh = await this.ds.getRepository(B2bOrder).findOneByOrFail({ id: o.id });
    const profile = await this.ds.getRepository(DistributorProfile).findOneBy({ userId: fresh.distributorId });
    return this.orderView(fresh, null, null, profile);
  }

  /**
   * The seller paid in Razorpay's checkout: check the signature and the
   * payment with Razorpay (amount, order, captured), then issue the tickets.
   */
  async confirmRazorpay(userId: string, orderId: string, payload: Record<string, unknown>) {
    const o = await this.ds.getRepository(B2bOrder).findOneBy({ id: orderId, resellerId: userId });
    if (!o) throw new ApiError('NOT_FOUND', 'Order not found');
    const rzp = o.gateway === 'razorpay' && o.gatewayRef ? await this.razorpayFor(o.distributorId) : null;
    if (!rzp) throw new ApiError('VALIDATION_ERROR', 'This order isn’t paid through Razorpay');
    if (o.status !== 'paid') {
      let r;
      try {
        r = await rzp.verifyClientPayment({ id: o.id, orderRef: o.gatewayRef!, totalPaise: o.totalPaise }, payload);
      } catch (e) {
        this.log.error(`Razorpay verify failed for ${o.code}: ${(e as Error).message}`);
        throw new ApiError('SERVER_ERROR', 'Couldn’t confirm the payment yet. If money left your account, the tickets go out by themselves shortly.');
      }
      if (!r.ok) throw new ApiError('PAYMENT_FAILED', r.reason);
      await this.confirmGatewayPayment('razorpay', o.gatewayRef!, o.totalPaise, r.paymentId);
    }
    const fresh = await this.ds.getRepository(B2bOrder).findOneByOrFail({ id: o.id });
    const profile = await this.ds.getRepository(DistributorProfile).findOneBy({ userId: fresh.distributorId });
    return this.orderView(fresh, null, null, profile);
  }

  /**
   * The seller finished Cashfree's checkout: ask Cashfree (order paid, exact
   * amount, a successful payment), then issue the tickets. The app's word is
   * never enough; the signed webhook does the same if the app closed.
   */
  async confirmCashfree(userId: string, orderId: string) {
    const o = await this.ds.getRepository(B2bOrder).findOneBy({ id: orderId, resellerId: userId });
    if (!o) throw new ApiError('NOT_FOUND', 'Order not found');
    const cf = o.gateway === 'cashfree' && o.gatewayRef ? await this.cashfreeFor(o.distributorId) : null;
    if (!cf) throw new ApiError('VALIDATION_ERROR', 'This order isn’t paid through Cashfree');
    if (o.status !== 'paid') {
      let r;
      try {
        r = await cf.check(o.gatewayRef!, o.totalPaise);
      } catch (e) {
        this.log.error(`Cashfree check failed for ${o.code}: ${(e as Error).message}`);
        throw new ApiError('SERVER_ERROR', 'Couldn’t confirm the payment yet. If money left your account, the tickets go out by themselves shortly.');
      }
      // Still in flight: the order stays awaiting payment; the webhook (or the next tap) confirms it.
      if (!r.ok && !r.pending) throw new ApiError('PAYMENT_FAILED', r.reason);
      if (r.ok) await this.confirmGatewayPayment('cashfree', o.gatewayRef!, o.totalPaise, r.paymentId);
    }
    const fresh = await this.ds.getRepository(B2bOrder).findOneByOrFail({ id: o.id });
    const profile = await this.ds.getRepository(DistributorProfile).findOneBy({ userId: fresh.distributorId });
    return this.orderView(fresh, null, null, profile);
  }

  /** The seller's app asks whether YouPI has seen the payment yet. */
  async checkPayment(userId: string, orderId: string) {
    const o = await this.ds.getRepository(B2bOrder).findOneBy({ id: orderId, resellerId: userId });
    if (!o) throw new ApiError('NOT_FOUND', 'Order not found');
    const youpi = o.gatewayRef && o.gateway !== 'razorpay' && o.gateway !== 'cashfree' ? await this.youpiFor(o.distributorId) : null;
    if (youpi && ['awaiting_payment', 'payment_submitted', 'expired'].includes(o.status)) {
      const p = await youpi.getPayment(o.gatewayRef!).catch(() => null);
      if (p && youpiOutcome(p.status, config().payment.youpiAccept) === 'paid') await this.confirmGatewayPayment('youpi', p.paymentId, p.amountPaise, p.paymentId, null);
    }
    const fresh = await this.ds.getRepository(B2bOrder).findOneByOrFail({ id: o.id });
    const profile = await this.ds.getRepository(DistributorProfile).findOneBy({ userId: fresh.distributorId });
    return this.orderView(fresh, null, null, profile);
  }

  private cleanRecipients(list: Recipient[], quantity: number, listPricePaise: number): Recipient[] {
    if (!list?.length) throw new ApiError('VALIDATION_ERROR', 'Add at least one phone number to send the tickets to');
    const out = list.map((r) => ({
      phone: (r.phone ?? '').replace(/\D/g, '').slice(-10),
      name: r.name?.trim() || null,
      email: r.email?.trim() || null,
      qty: Math.trunc(r.qty),
      salePricePaise: r.salePricePaise == null ? null : Math.trunc(r.salePricePaise),
    }));
    for (const r of out) {
      if (!PHONE.test(r.phone)) throw new ApiError('VALIDATION_ERROR', `${r.phone || 'A number'} isn’t a valid 10-digit mobile number`);
      if (!(r.qty >= 1)) throw new ApiError('VALIDATION_ERROR', 'Each number needs at least one ticket');
      if (r.salePricePaise != null && (r.salePricePaise < 0 || r.salePricePaise > listPricePaise)) {
        throw new ApiError('VALIDATION_ERROR', `Selling price can’t be above the ticket price (${this.rupees(listPricePaise)})`);
      }
      if (r.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.email)) throw new ApiError('VALIDATION_ERROR', `${r.email} isn’t a valid email`);
    }
    if (out.reduce((n, r) => n + r.qty, 0) !== quantity) throw new ApiError('VALIDATION_ERROR', 'The tickets per number must add up to the quantity');
    return out;
  }

  /** Issues an order's tickets to its recipients (stock moves from held to sold). */
  private async issue(m: EntityManager, order: B2bOrder, event: EventEntity, tier: Tier, status: 'issued_unpaid' | 'paid') {
    const seller = await m.findOneBy(Reseller, { userId: order.resellerId });
    const sellerUser = await m.findOneBy(User, { id: order.resellerId });
    const sellerName = seller?.displayName ?? sellerUser?.name ?? 'a GatePass seller';
    const ids: string[] = [];
    for (const r of order.recipients) {
      const res = await this.booking.issueChannelTickets(m, {
        event, tier, phone: r.phone, name: r.name ?? null, quantity: r.qty, gateway: 'b2b',
        // The organiser's side of a B2B ticket is its B2B rate (what the distributor owes).
        totalPaise: order.b2bRatePaise * r.qty, note: null, fromReserved: true,
        attribution: {
          source: 'b2b', orderId: order.id, orderCode: order.code, resellerId: order.resellerId, sellerName,
          listPricePaise: String(order.listPricePaise), ...(r.salePricePaise != null ? { salePricePaise: String(r.salePricePaise) } : {}),
        },
        title: `Your tickets from ${sellerName}`,
        fromName: sellerName,
      });
      ids.push(res.booking.id);
    }
    order.bookingIds = ids;
    order.issuedAt = new Date();
    order.status = status;
    if (status === 'paid') order.paidAt = new Date();
    order.expiresAt = null;
    return m.save(order);
  }

  async submitUtr(userId: string, orderId: string, utr: string) {
    return this.ds.transaction(async (m) => {
      const o = await this.lockOrder(m, orderId);
      if (o.resellerId !== userId) throw new ApiError('NOT_FOUND', 'Order not found');
      if (!['awaiting_payment', 'payment_submitted', 'issued_unpaid'].includes(o.status)) throw new ApiError('CONFLICT', `This order is ${o.status.replace('_', ' ')}`);
      const ref = utr.trim();
      // One bank transfer pays one order: the same reference on a second order
      // would look like a second payment to the distributor.
      const reused = await m.createQueryBuilder(B2bOrder, 'x')
        .where('x."distributorId" = :d AND x.id <> :id AND upper(x.utr) = upper(:ref) AND x.status <> :c', { d: o.distributorId, id: o.id, ref, c: 'cancelled' })
        .getCount();
      if (reused) throw new ApiError('VALIDATION_ERROR', 'This UPI reference was already used for another order. Check the reference and try again.', { utr: 'Already used' });
      o.utr = ref;
      if (o.status === 'awaiting_payment') o.status = 'payment_submitted';
      await m.save(o);
      await notify(m, o.distributorId, 'booking', 'Payment sent', `Order ${o.code}: ${this.rupees(o.totalPaise)} paid · UPI ref ${o.utr}. Confirm when it reaches you.`, { eventId: o.eventId });
      return this.orderView(o);
    });
  }

  /** Distributor confirms the money arrived: unissued orders issue now; trusted ones are marked paid. */
  async confirm(distributorId: string, orderId: string) {
    return (await this.confirmOrder(distributorId, orderId)).view;
  }

  /** As [confirm]; `changed` says whether this call moved the order to paid. */
  private async confirmOrder(distributorId: string, orderId: string) {
    return this.ds.transaction(async (m) => {
      let o = await this.lockOrder(m, orderId);
      if (o.distributorId !== distributorId) throw new ApiError('NOT_FOUND', 'Order not found');
      if (o.status === 'paid') return { view: this.orderView(o), changed: false };
      if (o.status === 'cancelled') throw new ApiError('CONFLICT', 'This order was cancelled');
      // Final: the seller's payment for it was returned (or is being returned by hand).
      if (o.status === 'refunded' || o.status === 'refund_due') throw new ApiError('CONFLICT', 'This order closed and the seller’s payment was returned');
      const event = await m.findOneByOrFail(EventEntity, { id: o.eventId });
      const tier = await m.createQueryBuilder(Tier, 't').setLock('pessimistic_write').where('t.id = :id', { id: o.tierId }).getOneOrFail();
      if (o.status === 'issued_unpaid') {
        o.status = 'paid';
        o.paidAt = new Date();
        o = await m.save(o);
      } else {
        if (o.status === 'expired') {
          // Paid after the hold lapsed: take the tickets again if they're still there.
          const s = this.tierStock(tier);
          if (o.quantity > s.available) throw new ApiError('SOLD_OUT', 'The hold expired and these tickets have since sold. The seller’s payment will be returned.');
          await m.createQueryBuilder().update(Tier).set({ reserved: () => `"reserved" + ${o.quantity}`, b2bSold: () => `"b2bSold" + ${o.quantity}` })
            .where('id = :id', { id: tier.id }).execute();
        }
        o = await this.issue(m, o, event, tier, 'paid');
      }
      await notify(m, o.resellerId, 'booking', 'Payment confirmed', `Order ${o.code}: tickets for ${event.title} have been sent.`, { eventId: event.id });
      return { view: this.orderView(o, event, tier), changed: true };
    });
  }

  /**
   * Cancels an order that hasn't issued tickets; the held tickets go back on
   * sale. A Cashfree order is checked with Cashfree first: if it was paid it
   * is confirmed instead, if a payment is going through it can't be cancelled
   * yet, otherwise the Cashfree order is ended so it can't be paid later.
   */
  async cancel(byUserId: string, orderId: string, asDistributor: boolean) {
    const pre = await this.ds.getRepository(B2bOrder).findOneBy({ id: orderId });
    if (pre && pre.gateway === 'cashfree' && pre.gatewayRef && (asDistributor ? pre.distributorId === byUserId : pre.resellerId === byUserId)
      && ['awaiting_payment', 'payment_submitted'].includes(pre.status) && !(!asDistributor && pre.status === 'payment_submitted')) {
      let state: 'paid' | 'busy' | 'closed';
      try {
        state = await this.closeCashfreeOrder(pre);
      } catch (e) {
        this.log.warn(`Cashfree close for ${pre.code} failed: ${(e as Error).message}`);
        throw new ApiError('SERVER_ERROR', 'Couldn’t reach Cashfree to cancel this order. Try again in a moment.');
      }
      if (state === 'paid') throw new ApiError('CONFLICT', 'This order has just been paid, so it can’t be cancelled. The tickets have been sent.');
      // A payment stuck "in flight" can't hold an order forever: an hour past its hold it can be cancelled (a late success is returned).
      const stuck = Date.now() - (pre.expiresAt ?? pre.createdAt).getTime() > IN_FLIGHT_CAP_MS;
      if (state === 'busy' && !stuck) throw new ApiError('CONFLICT', 'A payment for this order is still going through. Wait a few minutes; if it doesn’t complete, you can cancel then.');
    }
    return this.ds.transaction(async (m) => {
      const o = await this.lockOrder(m, orderId);
      if (asDistributor ? o.distributorId !== byUserId : o.resellerId !== byUserId) throw new ApiError('NOT_FOUND', 'Order not found');
      if (!['awaiting_payment', 'payment_submitted'].includes(o.status)) {
        throw new ApiError('CONFLICT', o.issuedAt ? 'Tickets are already issued; they can’t be cancelled here' : `This order is ${o.status}`);
      }
      if (!asDistributor && o.status === 'payment_submitted') throw new ApiError('CONFLICT', 'You’ve marked this as paid. Ask your distributor to cancel it.');
      await this.release(m, o);
      o.status = 'cancelled';
      await m.save(o);
      if (o.gatewayRef) void this.youpiClient?.cancel(o.gatewayRef); // free the payer slot
      return this.orderView(o);
    });
  }

  private async release(m: EntityManager, o: B2bOrder) {
    await m.createQueryBuilder().update(Tier)
      .set({ reserved: () => `GREATEST("reserved" - ${o.quantity}, 0)`, b2bSold: () => `GREATEST("b2bSold" - ${o.quantity}, 0)` })
      .where('id = :id', { id: o.tierId }).execute();
  }

  /**
   * Unpaid orders past their hold give their tickets back (paid-but-unconfirmed
   * ones wait for the distributor). One sweep at a time (in this process, and
   * across instances by an advisory lock).
   *  1. Orders not on Cashfree first: database only, never held up by a gateway.
   *  2. Cashfree orders, oldest first, bounded: at most [CF_PER_TICK] per run,
   *     [CF_PARALLEL] at a time, 5 s per Cashfree call, and nothing new started
   *     after [CF_BUDGET_MS]. Each is checked first: paid → confirmed instead; a
   *     payment going through, or Cashfree unreachable → looked at again in five
   *     minutes; else ended at Cashfree, then expired. An hour past its hold an
   *     order expires whatever Cashfree says (a later payment is returned).
   */
  async expireDue(): Promise<number> {
    if (this.expiring) return 0;
    this.expiring = true;
    try {
      return (await withSweepLock(this.ds, SWEEP_LOCK.b2bExpiry, () => this.expireDueNow())) ?? 0;
    } finally {
      this.expiring = false;
    }
  }

  static CF_PER_TICK = 20;
  static CF_PARALLEL = 4;
  static CF_BUDGET_MS = 10_000;
  private expiring = false;
  /** Cashfree orders to leave alone until then (a payment in flight, or Cashfree unreachable). */
  private readonly cfRecheckAt = new Map<string, number>();

  private async expireDueNow(): Promise<number> {
    const now = Date.now();
    const due = (gw: 'cashfree' | 'other') => this.ds.getRepository(B2bOrder).createQueryBuilder('o')
      .where('o.status = :s AND o."expiresAt" < :now', { s: 'awaiting_payment', now: new Date(now) })
      .andWhere(gw === 'cashfree' ? 'o.gateway = :cf' : '(o.gateway IS NULL OR o.gateway <> :cf)', { cf: 'cashfree' })
      .orderBy('o."expiresAt"', 'ASC').take(200).getMany();
    let n = 0;
    for (const d of await due('other')) if (await this.expireOne(d.id)) n++;

    for (const [id, at] of this.cfRecheckAt) if (at <= now) this.cfRecheckAt.delete(id);
    const cf = (await due('cashfree')).filter((d) => !this.cfRecheckAt.has(d.id)).slice(0, B2bService.CF_PER_TICK);
    await boundedEach(cf, { concurrency: B2bService.CF_PARALLEL, budgetMs: B2bService.CF_BUDGET_MS }, async (d) => {
      const overdue = now - (d.expiresAt?.getTime() ?? now) > IN_FLIGHT_CAP_MS;
      const state = !d.gatewayRef ? 'closed' : await this.closeCashfreeOrder(d, 5_000).catch((e: Error) => {
        this.log.warn(`Cashfree close for ${d.code} failed: ${e.message}`);
        return 'unreachable' as const;
      });
      if (state === 'paid') return;
      if (state === 'closed' || overdue) {
        if (await this.expireOne(d.id)) n++;
        this.cfRecheckAt.delete(d.id);
      } else {
        this.cfRecheckAt.set(d.id, now + 5 * 60_000);
      }
    });
    return n;
  }

  private async expireOne(id: string) {
    return this.ds.transaction(async (m) => {
      const o = await this.lockOrder(m, id);
      if (o.status !== 'awaiting_payment') return false;
      await this.release(m, o);
      o.status = 'expired';
      await m.save(o);
      return true;
    });
  }

  private async lockOrder(m: EntityManager, id: string) {
    const o = await m.createQueryBuilder(B2bOrder, 'o').setLock('pessimistic_write').where('o.id = :id', { id }).getOne();
    if (!o) throw new ApiError('NOT_FOUND', 'Order not found');
    return o;
  }

  async orders(filter: { distributorId?: string; resellerId?: string; status?: string; eventId?: string }, page = 1, limit = 20) {
    const where: Record<string, unknown> = {};
    if (filter.distributorId) where.distributorId = filter.distributorId;
    if (filter.resellerId) where.resellerId = filter.resellerId;
    if (filter.eventId) where.eventId = filter.eventId;
    if (filter.status === 'open') where.status = In(['awaiting_payment', 'payment_submitted', 'issued_unpaid']);
    else if (filter.status) where.status = filter.status;
    const [rows, total] = await this.ds.getRepository(B2bOrder).findAndCount({ where, order: { createdAt: 'DESC' }, skip: (page - 1) * limit, take: limit });
    const events = rows.length ? await this.ds.getRepository(EventEntity).findBy({ id: In([...new Set(rows.map((r) => r.eventId))]) }) : [];
    const tiers = rows.length ? await this.ds.getRepository(Tier).findBy({ id: In([...new Set(rows.map((r) => r.tierId))]) }) : [];
    const sellers = rows.length ? await this.ds.getRepository(Reseller).findBy({ userId: In([...new Set(rows.map((r) => r.resellerId))]) }) : [];
    const users = rows.length ? await this.ds.getRepository(User).findBy({ id: In([...new Set(rows.map((r) => r.resellerId))]) }) : [];
    const profile = filter.resellerId && rows.length ? await this.ds.getRepository(DistributorProfile).findOneBy({ userId: rows[0].distributorId }) : null;
    return {
      items: rows.map((o) => ({
        ...this.orderView(o, events.find((e) => e.id === o.eventId), tiers.find((t) => t.id === o.tierId), profile),
        seller: { userId: o.resellerId, name: sellers.find((s) => s.userId === o.resellerId)?.displayName ?? users.find((u) => u.id === o.resellerId)?.name ?? null, phone: users.find((u) => u.id === o.resellerId)?.phone ?? null },
      })),
      page, total,
    };
  }

  orderView(o: B2bOrder, event?: EventEntity | null, tier?: Tier | null, profile?: DistributorProfile | null, cashfree?: CashfreeView | null) {
    const pay = profile?.upiId
      ? `upi://pay?pa=${encodeURIComponent(profile.upiId)}&pn=${encodeURIComponent(profile.payeeName ?? 'GatePass distributor')}&am=${(o.totalPaise / 100).toFixed(2)}&cu=INR&tn=${encodeURIComponent(`GatePass ${o.code}`)}`
      : null;
    return {
      id: o.id, code: o.code, status: o.status, eventId: o.eventId, eventTitle: event?.title ?? null, tierId: o.tierId, tierName: tier?.name ?? null,
      quantity: o.quantity, unitPricePaise: o.unitPricePaise, feePaise: o.feePaise ?? 0, totalPaise: o.totalPaise, listPricePaise: o.listPricePaise,
      recipients: o.recipients, utr: o.utr, createdAt: o.createdAt?.toISOString() ?? null, expiresAt: o.expiresAt?.toISOString() ?? null,
      issuedAt: o.issuedAt?.toISOString() ?? null, paidAt: o.paidAt?.toISOString() ?? null,
      payTo: profile ? { upiId: profile.upiId, payeeName: profile.payeeName, upiUri: pay, checkoutUrl: o.checkoutUrl ?? null } : undefined,
      /** Payment confirms itself (Razorpay, or YouPI watching the distributor's UPI). */
      autoConfirm: !!o.gatewayRef,
      /** Test server: the seller's app offers a pretend payment (`POST reseller/orders/:id/test-pay`). */
      testPay: this.pretendPay(o),
      gateway: o.gateway ?? null,
      /** Razorpay checkout for the seller's app (public key id + order id; never a secret). */
      razorpay: o.gateway === 'razorpay' && o.gatewayRef && this.razorpay ? { keyId: this.razorpay.keyId, orderId: o.gatewayRef } : null,
      /** Cashfree checkout for the seller's app (order id + payment session; never a secret). Sent when the order is made and by `POST …/pay`. */
      cashfree: o.gateway === 'cashfree' && cashfree ? cashfree : null,
    };
  }

  // ───────────── reports ─────────────

  /**
   * The distributor's books per event: what they owe the organiser (B2B rate ×
   * tickets, of which GatePass's commission), what sellers paid and still owe,
   * and the distributor's own margin. Only the distributor sees this.
   */
  async report(distributorId: string) {
    const orders = await this.ds.getRepository(B2bOrder).findBy({ distributorId, status: In(['issued_unpaid', 'paid', 'payment_submitted', 'awaiting_payment']) });
    const events = orders.length ? await this.ds.getRepository(EventEntity).findBy({ id: In([...new Set(orders.map((o) => o.eventId))]) }) : [];
    const sellers = orders.length ? await this.ds.getRepository(Reseller).findBy({ userId: In([...new Set(orders.map((o) => o.resellerId))]) }) : [];
    const items = events.map((e) => {
      const os = orders.filter((o) => o.eventId === e.id);
      const issued = os.filter((o) => o.status === 'paid' || o.status === 'issued_unpaid');
      const tickets = issued.reduce((n, o) => n + o.quantity, 0);
      const owed = issued.reduce((n, o) => n + o.b2bRatePaise * o.quantity, 0);
      const commission = issued.reduce((n, o) => n + pct(o.b2bRatePaise * o.quantity, o.b2bPct), 0);
      const collected = os.filter((o) => o.status === 'paid').reduce((n, o) => n + o.totalPaise, 0);
      const toCollect = os.filter((o) => o.status === 'issued_unpaid').reduce((n, o) => n + o.totalPaise, 0);
      const toConfirm = os.filter((o) => o.status === 'payment_submitted').reduce((n, o) => n + o.totalPaise, 0);
      const bySeller = [...new Set(issued.map((o) => o.resellerId))].map((sid) => {
        const so = issued.filter((o) => o.resellerId === sid);
        return {
          userId: sid, name: sellers.find((s) => s.userId === sid)?.displayName ?? null,
          tickets: so.reduce((n, o) => n + o.quantity, 0),
          soldPaise: so.reduce((n, o) => n + o.totalPaise, 0),
          marginPaise: so.reduce((n, o) => n + (o.unitPricePaise - o.b2bRatePaise) * o.quantity, 0),
          unpaidPaise: so.filter((o) => o.status === 'issued_unpaid').reduce((n, o) => n + o.totalPaise, 0),
        };
      });
      return {
        eventId: e.id, title: e.title, startDate: e.startDate?.toISOString() ?? null,
        tickets,
        owedToOrganiserPaise: owed,
        gatepassCommissionPaise: commission,
        organiserKeepsPaise: owed - commission,
        collectedPaise: collected,
        unpaidBySellersPaise: toCollect,
        awaitingConfirmationPaise: toConfirm,
        marginPaise: issued.reduce((n, o) => n + (o.unitPricePaise - o.b2bRatePaise) * o.quantity, 0),
        /** Booking fees sellers paid with their orders: GatePass's, to hand over. */
        bookingFeesPaise: issued.reduce((n, o) => n + (o.feePaise ?? 0), 0),
        sellers: bySeller,
      };
    });
    return { items: items.sort((a, b) => (a.startDate ?? '').localeCompare(b.startDate ?? '')) };
  }

  rupees(p: number) {
    return `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  }
}
