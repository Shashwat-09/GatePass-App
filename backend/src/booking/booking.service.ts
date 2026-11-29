import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomBytes, randomUUID } from 'crypto';
import { DataSource, EntityManager, In, IsNull, LessThan, MoreThan, Not } from 'typeorm';
import { ApiError } from '../common/api-error';
import { commercialOf, compsIssued } from '../organiser/settlement';
import { signPath, signTicketQr } from '../common/signing';
import { config } from '../config/config';
import {
  ApprovalRequest, Booking, BookingItem, EventEntity, EventSession, FormResponse, PromoCode, PromoRedemption, SeatReservation, SeatSection, Ticket, Tier, User, WalletEntry,
} from '../db/entities';
import { currentPrice, FeeConfig, PromoError, quote, Quote, sameState } from '../pricing/pricing';
import { KvStore } from '../infra/kv.service';
import { eventBadge } from '../events/event-status';
import { istDate } from '../common/ist';
import { FormResponseInput, FormsService } from '../forms/forms.service';
import { queueTicketWhatsApp, usedApp } from '../messaging/outbox';
import { effectiveFee, SettingsService } from '../settings/settings.service';
import { notify } from '../notifications/notify';
import { issueBookingVouchers } from '../vouchers/voucher-core';
import { CashfreeGateway, cashfreePaymentId, GatewayRegistry, PaymentGateway, YouPiGateway } from '../payments/gateway';
import { boundedEach, IN_FLIGHT_CAP_MS, SWEEP_LOCK, withSweepLock } from '../payments/sweep';

export interface CheckoutOptions {
  promoCode?: string;
  useCoins?: boolean;
  /** Buyer's state for GST (defaults to the profile state). */
  billingState?: string;
  /** Seat hold from POST booking/seat-reserve: the booking takes exactly those seats. */
  reservationToken?: string;
  /** Registration form answers (see FormsService.check). */
  formResponses?: FormResponseInput[];
  /** Marketing source (utm_*, click ids, affiliate ref). */
  attribution?: Record<string, string> | null;
}

export interface BookItemInput {
  tierId?: string;
  qty?: number;
  /** Bundle passes: the chosen show for each night. */
  sessionIds?: string[];
  sectionId?: string;
  row?: number;
  col?: number;
}

const PG_UNIQUE_VIOLATION = '23505';
/** The retry job leaves a payment return alone this long after the first attempt. */
const REFUND_RETRY_MIN_AGE_SEC = 120;
export { currentPrice };
const INVOICE_LINK_TTL_SEC = 7 * 86400;

/** Seat keys a booking line holds (older lines only have row/col). */
function seatKeysOf(it: BookingItem): string[] {
  return it.seatKeys ?? (it.sectionId && it.row != null ? [`${it.row}-${it.col}`] : []);
}

/** "Gold · Row B Seat 4 · Gate 2"; seat numbers skip aisles; standing: "Fan pit · Standing". */
export function seatLabel(sec: SeatSection, row?: number, col?: number): string {
  const gate = sec.gate ? ` · ${sec.gate}` : '';
  if (row == null || col == null) return `${sec.name} · Standing${gate}`;
  const rowName = sec.rowLabels?.[row] ?? String(row + 1);
  let n = 0;
  for (let c = 0; c <= col; c++) if (!sec.gaps?.includes(`${row}-${c}`)) n++;
  return `${sec.name} · Row ${rowName} Seat ${n}${gate}`;
}

function holdView(token: string, expiresAt: Date, lines: BookingItem[]) {
  return {
    reservationToken: token,
    expiresAt: expiresAt.toISOString(),
    items: lines.map((l) => ({
      sectionId: l.sectionId, sectionName: l.sectionName, standing: !!l.standing, row: l.row ?? null, col: l.col ?? null,
      qty: l.qty ?? 1, seatKeys: l.seatKeys ?? [], label: l.label ?? null, unitPricePaise: l.unitPricePaise,
    })),
    subtotalPaise: lines.reduce((n, l) => n + l.unitPricePaise * (l.qty ?? 1), 0),
  };
}

function bookingCode() {
  // 8 chars from an unambiguous alphabet (~40 bits) — unique index guards collisions.
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  return 'GP-' + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function invoiceUrl(bookingId: string) {
  return signPath(`api/invoices/${bookingId}.pdf`, INVOICE_LINK_TTL_SEC);
}


/** Every IST calendar day of a season pass, first to last ('YYYY-MM-DD'). At most 60. */
export function seasonDays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end && out.length < 60; t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** A paid booking can't be completed (stock or coins gone): roll back what was taken and refund. */
class ConfirmBlocked extends Error {}

@Injectable()
export class BookingService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Booking');
  private timer?: NodeJS.Timeout;
  /**
   * Gateways by name: a booking is verified, confirmed and refunded through
   * the gateway it was made with (booking.gateway), even after
   * PAYMENT_GATEWAY changes, while that gateway's credentials are set.
   */
  readonly gateways: GatewayRegistry;

  constructor(
    private readonly ds: DataSource,
    private readonly gateway: PaymentGateway,
    private readonly kv: KvStore,
    private readonly forms: FormsService,
    private readonly settings: SettingsService,
  ) {
    this.gateways = new GatewayRegistry(gateway);
  }

  /** The gateway a booking was made with, if this server can still reach it. */
  gatewayFor(name: string | null | undefined): PaymentGateway | null {
    return this.gateways.get(name);
  }

  onModuleInit() {
    if (config().sweeperEnabled) {
      this.timer = setInterval(() => {
        void this.expireStaleBookings().catch((e) => this.log.error(e));
        void this.retryRefunds().catch((e) => this.log.error(e));
      }, 60_000);
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ───────────────────────────── create (book-ticket) ─────────────────────────────

  async book(userId: string, eventId: string, items: BookItemInput[], opts: CheckoutOptions = {}, idempotencyKey?: string) {
    // Per-user checkout limit (each attempt holds stock for the hold window).
    if ((await this.kv.incr(`rl:book:user:${userId}`, 60)) > 20) {
      throw new ApiError('RATE_LIMITED', 'Too many checkout attempts. Wait a minute and try again.');
    }
    if (idempotencyKey) {
      const prev = await this.ds.getRepository(Booking).findOne({ where: { userId, idempotencyKey } });
      if (prev) {
        if (prev.status === 'confirmed' && prev.payablePaise === 0) return this.quote(prev);
        if (prev.status !== 'pending' || prev.expiresAt.getTime() <= Date.now()) {
          throw new ApiError('CONFLICT', 'This checkout has already finished; start a new one');
        }
        // Cashfree: the same order stays payable; hand the app its checkout session again.
        const prevGw = this.gatewayFor(prev.gateway);
        if (prevGw instanceof CashfreeGateway && prev.orderRef) {
          const s = await prevGw.client.session(prev.orderRef).catch(() => null);
          if (s?.paymentSessionId) return { ...this.quote(prev), paymentSessionId: s.paymentSessionId, gatewayEnv: s.gatewayEnv };
        }
        return this.quote(prev);
      }
    }

    const holdMs = config().bookingHoldSec * 1000;
    let booking: Booking;
    const replaced: Booking[] = [];
    try {
      booking = await this.ds.transaction(async (m) => {
        const event = await this.bookableEvent(m, eventId);
        // Serialize this user's concurrent checkouts so the per-user limits hold.
        const user = await m.createQueryBuilder(User, 'u').setLock('pessimistic_write').where('u.id = :userId', { userId }).getOneOrFail();

        // One unpaid order per person per event (docs/09 #21): starting a new
        // checkout lets go of the tickets their earlier unpaid one was holding,
        // so nobody can sit on an event's stock by opening checkout after checkout.
        const earlier = await m.createQueryBuilder(Booking, 'b').setLock('pessimistic_write')
          .where('b."userId" = :userId AND b."eventId" = :eventId AND b.status = :s', { userId, eventId: event.id, s: 'pending' })
          .getMany();
        for (const old of earlier) {
          await this.releaseHeld(m, old);
          old.status = 'failed';
          old.failureReason = 'Replaced by a newer checkout';
          await m.save(old);
          replaced.push(old);
        }

        const id = randomUUID();
        const expiresAt = new Date(Date.now() + holdMs);
        if (opts.reservationToken && !event.hasSeatMap) {
          throw new ApiError('VALIDATION_ERROR', 'This event has no seat map');
        }
        if (!opts.reservationToken && !items?.length) {
          throw new ApiError('VALIDATION_ERROR', 'Choose your tickets', { items: 'At least one item is required' });
        }
        const lines = !event.hasSeatMap
          ? await this.reserveTiers(m, event, items, userId)
          : opts.reservationToken
            ? await this.takeHold(m, event, userId, opts.reservationToken, id, expiresAt)
            : await this.claimSeats(m, event.id, await this.seatLines(m, event, items), { bookingId: id, holdToken: null, userId, expiresAt });
        const formRows = await this.checkForms(m, event.id, userId, lines, opts.formResponses);

        const priced = await this.price(m, event, user, lines, opts, true);
        const b = await m.save(m.create(Booking, {
          id, code: bookingCode(), userId, eventId: event.id, status: 'pending',
          basePaise: priced.q.basePaise, discountPaise: priced.q.discountPaise,
          offerDiscountPaise: priced.q.offerDiscountPaise, promoDiscountPaise: priced.q.promoDiscountPaise,
          promoCodeId: priced.promo?.id ?? null, feePaise: priced.q.feePaise, absorbedFeePaise: priced.q.absorbedFeePaise, taxPaise: priced.q.taxPaise,
          gst: priced.q.gst as unknown as Record<string, unknown>, billingState: priced.billingState,
          totalPaise: priced.q.totalPaise, coinsPaise: priced.q.coinsPaise, payablePaise: priced.q.payablePaise,
          gateway: priced.q.payablePaise === 0 ? 'none' : this.gateway.name, orderRef: '', txnId: null,
          idempotencyKey: idempotencyKey ?? null, failureReason: null,
          items: lines.map((l, i) => ({ ...l, offerDiscountPaise: priced.q.lineOfferDiscounts[i] })),
          attribution: opts.attribution ?? null,
          expiresAt, confirmedAt: null,
        }));
        if (priced.promo) {
          await m.insert(PromoRedemption, { promoId: priced.promo.id, userId, bookingId: id, discountPaise: priced.q.promoDiscountPaise, status: 'held' });
        }
        if (formRows.length) await m.save(FormResponse, formRows.map((r) => m.create(FormResponse, { ...r, bookingId: id })));
        const approvalIds = lines.map((l) => l.approvalRequestId).filter((x): x is string => !!x);
        if (approvalIds.length) await m.update(ApprovalRequest, { id: In(approvalIds) }, { bookingId: id });
        if (priced.q.coinsPaise > 0) {
          await m.insert(WalletEntry, { userId, amountPaise: -priced.q.coinsPaise, kind: 'spend', bookingId: id, note: `Booking ${b.code}` });
        }
        return b;
      });
      // YouPI serves one payer per UPI ID at a time: free the replaced order's slot.
      for (const old of replaced) {
        const oldGw = this.gatewayFor(old.gateway);
        if (oldGw instanceof YouPiGateway && old.orderRef) void oldGw.client.cancel(old.orderRef);
      }
    } catch (err) {
      const e = err as { code?: string; constraint?: string };
      if (e?.code === PG_UNIQUE_VIOLATION) {
        if (e.constraint === 'uq_seat_reservation') {
          throw new ApiError('SOLD_OUT', 'One of those seats was just taken. Pick another.');
        }
        if (e.constraint === 'uq_booking_idempotency') {
          throw new ApiError('CONFLICT', 'Duplicate checkout request; retry');
        }
      }
      throw e;
    }

    // Nothing to charge (free tickets, or fully paid with coins): confirm now.
    if (booking.payablePaise === 0) {
      await this.confirm(booking.id, `free_${booking.id}`);
      return this.quote((await this.ds.getRepository(Booking).findOneByOrFail({ id: booking.id })));
    }

    // Create the gateway order outside the transaction (network call, no locks held).
    let checkoutUrl: string | undefined;
    let session: { paymentSessionId: string; gatewayEnv?: string } | undefined;
    try {
      const [ev, user] = await Promise.all([
        this.ds.getRepository(EventEntity).findOne({ where: { id: booking.eventId }, select: ['id', 'title'] }),
        this.ds.getRepository(User).findOne({ where: { id: userId }, select: ['id', 'name', 'phone'] }),
      ]);
      const order = await this.gateway.createOrder(booking.id, booking.payablePaise, {
        code: booking.code, description: ev ? `${ev.title} · ${booking.code}` : booking.code,
        phone: user?.phone, name: user?.name ?? undefined, customerId: userId,
        // Cashfree: the order stops taking payments when the hold ends (or at Cashfree's minimum).
        expiresAt: booking.expiresAt,
      });
      booking.orderRef = order.orderRef;
      checkoutUrl = order.checkoutUrl;
      if (order.paymentSessionId) session = { paymentSessionId: order.paymentSessionId, gatewayEnv: order.gatewayEnv };
      await this.ds.getRepository(Booking).update({ id: booking.id }, { orderRef: order.orderRef });
    } catch (e) {
      this.log.error(`createOrder failed for ${booking.id}: ${(e as Error).message}`);
      await this.fail(booking.id, 'Gateway order creation failed');
      throw new ApiError('PAYMENT_FAILED', 'Could not start payment. Please try again.');
    }
    // YouPI: the hosted checkout page the app opens. Cashfree: the SDK's payment session.
    return { ...this.quote(booking), ...(checkoutUrl ? { checkoutUrl } : {}), ...(session ?? {}) };
  }

  /** Price preview for the summary screen — same rules as checkout, nothing held. */
  async preview(userId: string, eventId: string, items: BookItemInput[], opts: CheckoutOptions = {}) {
    return this.ds.transaction(async (m) => {
      const event = await this.bookableEvent(m, eventId);
      const user = await m.findOneByOrFail(User, { id: userId });
      const lines = event.hasSeatMap ? await this.seatLines(m, event, items) : await this.priceTiers(m, event, items, userId, false);
      const priced = await this.price(m, event, user, lines, opts, false);
      return {
        ...this.breakdown(priced.q),
        promoCode: priced.promo?.code ?? null,
        coinBalancePaise: priced.coinBalance,
        billingState: priced.billingState,
        lines: lines.map((l, i) => ({
          tierId: l.tierId, name: l.tierName ?? l.sectionName, qty: l.qty ?? 1, unitPricePaise: l.unitPricePaise,
          offerDiscountPaise: priced.q.lineOfferDiscounts[i], phaseName: l.phaseName ?? null,
        })),
      };
    });
  }

  private async bookableEvent(m: EntityManager, eventId: string) {
    const event = await m.findOne(EventEntity, { where: { id: eventId } });
    if (!event) throw new ApiError('NOT_FOUND', 'Event not found');
    if (event.isWebOnly) throw new ApiError('VALIDATION_ERROR', 'Tickets for this event are sold on the organiser\'s website.');
    const badge = eventBadge(event);
    if (!badge.isBookable) {
      const why: Record<string, string> = {
        opening_soon: 'Tickets aren’t on sale yet', sale_ended: 'Ticket sales have closed', finished: 'This event has ended',
        cancelled: 'This event was cancelled', postponed: 'This event is postponed', draft: 'This event is not on sale',
      };
      throw new ApiError('VALIDATION_ERROR', why[badge.key] ?? 'This event is not on sale');
    }
    return event;
  }

  /** Runs the pricing engine: promo validation, fee config, GST state split, coins. */
  private async price(m: EntityManager, event: EventEntity, user: User, lines: BookingItem[], opts: CheckoutOptions, lock: boolean) {
    const tierIds = lines.map((l) => l.tierId).filter((x): x is string => !!x);
    const tiers = tierIds.length ? await m.findBy(Tier, { id: In(tierIds) }) : [];
    const engineLines = lines.map((l) => ({
      tierId: l.tierId, qty: l.qty ?? 1, unitPricePaise: l.unitPricePaise,
      offer: tiers.find((t) => t.id === l.tierId)?.offer ?? null,
    }));

    let promo: PromoCode | null = null;
    if (opts.promoCode?.trim()) promo = await this.validPromo(m, opts.promoCode, event.id, user.id, lock);

    const cfg = config().pricing;
    // The event's own fee settings, else the platform defaults (admin › Settings).
    const eff = effectiveFee(event, await this.settings.fees());
    const fee: FeeConfig = {
      type: eff.type, value: eff.value, paidBy: eff.paidBy,
      gstPct: cfg.gstPct, gstIncluded: cfg.gstIncluded, gstOn: cfg.gstOn,
    };
    const billingState = opts.billingState?.trim() || user.state || null;
    const intraState = sameState(billingState ?? cfg.organizerState, event.organizerState ?? cfg.organizerState);
    const coinBalance = await this.coinBalance(m, user.id);
    try {
      const q = quote(engineLines, fee, {
        intraState,
        coinsAvailable: opts.useCoins ? coinBalance : 0,
        promo: promo ? {
          id: promo.id, code: promo.code, type: promo.type, value: promo.value, maxDiscountPaise: promo.maxDiscountPaise,
          minOrderPaise: promo.minOrderPaise, minTickets: promo.minTickets, tierIds: promo.tierIds,
        } : null,
      });
      return { q, promo, billingState, coinBalance };
    } catch (e) {
      if (e instanceof PromoError) throw new ApiError('VALIDATION_ERROR', e.message, { promoCode: e.message });
      throw e;
    }
  }

  private async validPromo(m: EntityManager, raw: string, eventId: string, userId: string, lock: boolean) {
    const code = raw.trim().toUpperCase();
    const qb = m.createQueryBuilder(PromoCode, 'p').where('p.code = :code', { code });
    if (lock) qb.setLock('pessimistic_write');
    const p = await qb.getOne();
    const bad = (msg: string) => new ApiError('VALIDATION_ERROR', msg, { promoCode: msg });
    if (!p || !p.isActive) throw bad('Promo code doesn\'t exist');
    if (p.eventId && p.eventId !== eventId) throw bad('This promo code is not valid for this event.');
    const now = Date.now();
    if (p.startsAt && p.startsAt.getTime() > now) throw bad('This promo code is not active yet.');
    if (p.endsAt && p.endsAt.getTime() <= now) throw bad('This promo code has expired.');
    const live = { promoId: p.id, status: In(['held', 'used']) };
    if (p.usageLimit != null && (await m.countBy(PromoRedemption, live)) >= p.usageLimit) throw bad('This promo code has been fully used.');
    if (p.usageLimitPerUser != null && (await m.countBy(PromoRedemption, { ...live, userId })) >= p.usageLimitPerUser) {
      throw bad('You have already used this promo code.');
    }
    return p;
  }

  async coinBalance(m: EntityManager, userId: string) {
    const r = await m.createQueryBuilder(WalletEntry, 'w').select('COALESCE(SUM(w."amountPaise"),0)', 'b')
      .where('w."userId" = :userId', { userId }).getRawOne<{ b: string }>();
    return Math.max(0, Number(r?.b ?? 0));
  }

  private breakdown(q: Quote) {
    return {
      basePaise: q.basePaise, offerDiscountPaise: q.offerDiscountPaise, promoDiscountPaise: q.promoDiscountPaise,
      discountPaise: q.discountPaise, feePaise: q.feePaise, feePaidBy: q.absorbedFeePaise > 0 ? 'organiser' : 'customer', gst: q.gst, taxPaise: q.taxPaise,
      totalPaise: q.totalPaise, coinsPaise: q.coinsPaise, payablePaise: q.payablePaise, currency: 'INR',
    };
  }

  private quote(b: Booking) {
    return {
      bookingId: b.id, bookingCode: b.code, bookingStatus: b.status,
      basePaise: b.basePaise, offerDiscountPaise: b.offerDiscountPaise, promoDiscountPaise: b.promoDiscountPaise,
      discountPaise: b.discountPaise, feePaise: b.feePaise, feePaidBy: b.absorbedFeePaise > 0 ? 'organiser' : 'customer', gst: b.gst, taxPaise: b.taxPaise,
      totalPaise: b.totalPaise, coinsPaise: b.coinsPaise, payablePaise: b.payablePaise, currency: 'INR',
      orderRef: b.orderRef, gateway: b.gateway,
      // Public SDK key (Razorpay key id) — never a secret.
      gatewayToken: b.gateway === 'razorpay' ? config().payment.razorpayKeyId : b.gateway,
      expiresAt: b.expiresAt.toISOString(),
    };
  }

  /** Locks the tier rows, checks availability and moves stock into `reserved`. */
  private async reserveTiers(m: EntityManager, event: EventEntity, items: BookItemInput[], userId: string): Promise<BookingItem[]> {
    const lines = await this.priceTiers(m, event, items, userId, true);
    for (const l of lines) await m.increment(Tier, { id: l.tierId! }, 'reserved', l.qty!);
    return lines;
  }

  /** Validates GA items against tiers (stock, min qty, per-ticket limit) and prices them. */
  private async priceTiers(m: EntityManager, event: EventEntity, items: BookItemInput[], userId: string, lock: boolean): Promise<BookingItem[]> {
    const want = new Map<string, number>();
    const nights = new Map<string, string[]>();
    for (const it of items ?? []) {
      if (it.sectionId != null || !it.tierId) {
        throw new ApiError('VALIDATION_ERROR', 'Choose a ticket type', { items: 'tierId is required' });
      }
      const q = Math.floor(Number(it.qty));
      if (!Number.isFinite(q) || q < 1) throw new ApiError('VALIDATION_ERROR', 'Quantity must be at least 1');
      if (it.sessionIds?.length) {
        if (nights.has(it.tierId)) throw new ApiError('VALIDATION_ERROR', 'Add each pass once');
        nights.set(it.tierId, it.sessionIds);
      }
      want.set(it.tierId, (want.get(it.tierId) ?? 0) + q);
    }
    const ids = [...want.keys()].sort();
    const qb = m.createQueryBuilder(Tier, 't').where('t.id IN (:...ids) AND t.eventId = :eventId', { ids, eventId: event.id }).orderBy('t.id');
    if (lock) qb.setLock('pessimistic_write');
    const tiers = await qb.getMany().catch(() => [] as Tier[]); // malformed uuid → unknown below
    const lines: BookingItem[] = [];
    for (const id of ids) {
      const tier = tiers.find((t) => t.id === id);
      if (!tier) throw new ApiError('VALIDATION_ERROR', 'Unknown ticket type');
      if (!tier.isActive) throw new ApiError('VALIDATION_ERROR', 'This ticket is currently unavailable.');
      const qty = want.get(id)!;
      if (qty < tier.minQty) {
        throw new ApiError('VALIDATION_ERROR', `Minimum ${tier.minQty} for ${tier.name}`, { qty: `Min ${tier.minQty}` });
      }
      const available = tier.quantity - tier.sold - tier.reserved;
      if (qty > available) {
        throw new ApiError('SOLD_OUT', available > 0 ? `Only ${available} ${tier.name} left` : `${tier.name} is sold out`);
      }
      if (tier.sessionId) {
        const sess = await m.findOneBy(EventSession, { id: tier.sessionId });
        const end = sess ? (sess.endsAt ?? new Date(sess.startsAt.getTime() + 6 * 3600_000)) : null;
        if (!sess || !sess.isActive || !end || end.getTime() < Date.now()) {
          throw new ApiError('VALIDATION_ERROR', 'This show is no longer available. Please pick another date.');
        }
      }
      if (tier.passType === 'season' && tier.validTo && tier.validTo < istDate(new Date())) {
        throw new ApiError('VALIDATION_ERROR', 'This pass is no longer available.');
      }
      const sessionIds = tier.passType === 'bundle' ? await this.bundleNights(m, event, tier, nights.get(tier.id) ?? []) : undefined;
      const approvalRequestId = tier.requiresApproval ? await this.approvedRequest(m, userId, tier, qty, lock) : undefined;
      const p = currentPrice(tier);
      lines.push({
        tierId: tier.id, tierName: tier.name, qty, unitPricePaise: p.pricePaise, phaseName: p.phaseName ?? undefined,
        sessionId: tier.sessionId, sessionIds, approvalRequestId,
      });
    }
    return lines;
  }

  /** Bundle pass: exactly one available show per night, for the required number of nights. */
  private async bundleNights(m: EntityManager, event: EventEntity, tier: Tier, picked: string[]) {
    const all = await m.findBy(EventSession, { eventId: event.id, isActive: true });
    const live = all.filter((x) => (x.endsAt ?? new Date(x.startsAt.getTime() + 6 * 3600_000)).getTime() > Date.now());
    const allNights = new Set(live.map((x) => istDate(x.startsAt)));
    const need = tier.bundleNights ?? allNights.size;
    const chosen = [...new Set(picked)].map((id) => live.find((x) => x.id === id));
    if (chosen.some((x) => !x) || chosen.length !== picked.length) {
      throw new ApiError('VALIDATION_ERROR', 'One of the shows you picked is no longer available.');
    }
    const days = chosen.map((x) => istDate(x!.startsAt));
    if (new Set(days).size !== days.length) throw new ApiError('VALIDATION_ERROR', 'Pick one show per night.');
    if (chosen.length !== need) {
      throw new ApiError('VALIDATION_ERROR', `Pick ${need} night${need === 1 ? '' : 's'} for ${tier.name}.`, { sessionIds: `Pick ${need}` });
    }
    return chosen.sort((a, b) => a!.startsAt.getTime() - b!.startsAt.getTime()).map((x) => x!.id);
  }

  /** Request-to-book tickets: an approved request for at least `qty` that isn't in another live checkout. */
  private async approvedRequest(m: EntityManager, userId: string, tier: Tier, qty: number, lock: boolean) {
    const qb = m.createQueryBuilder(ApprovalRequest, 'r')
      .where('r."userId" = :userId AND r."tierId" = :tierId', { userId, tierId: tier.id }).orderBy('r."createdAt"', 'ASC');
    if (lock) qb.setLock('pessimistic_write');
    const reqs = await qb.getMany();
    for (const r of reqs.filter((x) => x.status === 'approved')) {
      if (r.bookingId) {
        const b = await m.findOneBy(Booking, { id: r.bookingId });
        if (b && b.status === 'pending' && b.expiresAt.getTime() > Date.now()) continue;
      }
      if (qty > r.quantity) {
        throw new ApiError('VALIDATION_ERROR', `You were approved for ${r.quantity} ${tier.name} ticket${r.quantity === 1 ? '' : 's'}.`);
      }
      return r.id;
    }
    if (reqs.some((x) => x.status === 'pending_review')) {
      throw new ApiError('VALIDATION_ERROR', 'Your request for this ticket is still under review.');
    }
    throw new ApiError('VALIDATION_ERROR', `${tier.name} needs the organiser's approval. Send a request first.`);
  }

  /** Registration answers: given at checkout, or saved with the approval request being bought. */
  private async checkForms(m: EntityManager, eventId: string, userId: string, lines: BookingItem[], given?: FormResponseInput[]) {
    let responses = given;
    const reqIds = lines.map((l) => l.approvalRequestId).filter((x): x is string => !!x);
    if (!responses?.length && reqIds.length) {
      const reqs = await m.findBy(ApprovalRequest, { id: In(reqIds) });
      responses = reqs.flatMap((r) => r.formResponses as FormResponseInput[]);
    }
    return this.forms.check(m, eventId, userId, lines.map((l) => ({ tierId: l.tierId, qty: l.qty ?? 1 })), responses ?? []);
  }

  /**
   * Validates seat / standing-area items against the map and prices them from
   * their sections. Nothing is held (used by preview and before claiming).
   */
  private async seatLines(m: EntityManager, event: EventEntity, items: BookItemInput[]): Promise<BookingItem[]> {
    const sections = await m.find(SeatSection, { where: { eventId: event.id } });
    const seen = new Set<string>();
    const lines: BookingItem[] = [];
    for (const it of items ?? []) {
      const sec = sections.find((s) => s.key === it.sectionId);
      if (!sec) throw new ApiError('VALIDATION_ERROR', 'Choose seats from the seat map', { items: 'sectionId is required' });
      if (sec.kind === 'standing') {
        const qty = Number(it.qty ?? 0);
        if (!Number.isInteger(qty) || qty < 1) throw new ApiError('VALIDATION_ERROR', `Choose how many places in ${sec.name}`);
        if (seen.has(sec.key)) throw new ApiError('VALIDATION_ERROR', 'Duplicate area in request');
        seen.add(sec.key);
        lines.push({
          sectionId: sec.key, sectionName: sec.name, qty, unitPricePaise: sec.pricePaise, standing: true, gate: sec.gate,
          label: seatLabel(sec),
        });
        continue;
      }
      const row = Number(it.row);
      const col = Number(it.col);
      const key = `${row}-${col}`;
      if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0 || row >= sec.rows || col >= sec.cols || sec.gaps.includes(key)) {
        throw new ApiError('VALIDATION_ERROR', 'Invalid seat');
      }
      if (seen.has(`${sec.key}:${key}`)) throw new ApiError('VALIDATION_ERROR', 'Duplicate seat in request');
      seen.add(`${sec.key}:${key}`);
      lines.push({
        sectionId: sec.key, sectionName: sec.name, row, col, qty: 1, unitPricePaise: sec.pricePaise, seatKeys: [key], gate: sec.gate,
        label: seatLabel(sec, row, col),
      });
    }
    return lines;
  }

  /**
   * Inserts `held` rows for the lines (a booking's or a pre-checkout hold's).
   * Seats: the unique index rejects a taken seat. Standing areas: the area row
   * is locked, then the lowest free places (`ga-N`) are taken up to capacity.
   */
  private async claimSeats(
    m: EntityManager, eventId: string, lines: BookingItem[],
    owner: { bookingId: string | null; holdToken: string | null; userId: string; expiresAt: Date },
  ): Promise<BookingItem[]> {
    for (const l of lines) {
      if (l.standing) {
        const sec = await m.createQueryBuilder(SeatSection, 's').setLock('pessimistic_write')
          .where('s."eventId" = :eventId AND s.key = :key', { eventId, key: l.sectionId }).getOneOrFail();
        await m.delete(SeatReservation, { eventId, sectionKey: sec.key, status: 'held', expiresAt: LessThan(new Date()) });
        const taken = new Set((await m.find(SeatReservation, { where: { eventId, sectionKey: sec.key }, select: ['seatKey'] })).map((r) => r.seatKey));
        const free: string[] = [];
        for (let i = 0; i < sec.capacity && free.length < l.qty!; i++) if (!taken.has(`ga-${i}`)) free.push(`ga-${i}`);
        if (free.length < l.qty!) {
          const left = Math.max(0, sec.capacity - taken.size);
          throw new ApiError('SOLD_OUT', left ? `Only ${left} place${left === 1 ? '' : 's'} left in ${sec.name}` : `${sec.name} is sold out`);
        }
        l.seatKeys = free;
      } else {
        const seatKey = l.seatKeys![0];
        await m.delete(SeatReservation, { eventId, sectionKey: l.sectionId, seatKey, status: 'held', expiresAt: LessThan(new Date()) });
        const taken = await m.findOne(SeatReservation, { where: { eventId, sectionKey: l.sectionId, seatKey } });
        if (taken) throw new ApiError('SOLD_OUT', `Seat ${l.label ?? seatKey} is taken`);
      }
      await m.insert(SeatReservation, l.seatKeys!.map((seatKey) => ({
        eventId, sectionKey: l.sectionId!, seatKey, bookingId: owner.bookingId, holdToken: owner.holdToken, userId: owner.userId,
        status: 'held' as const, expiresAt: owner.expiresAt,
      })));
    }
    return lines;
  }

  /** Moves a live seat hold onto a new booking; returns the held lines. */
  private async takeHold(m: EntityManager, event: EventEntity, userId: string, token: string, bookingId: string, expiresAt: Date) {
    const rows = await m.createQueryBuilder(SeatReservation, 'r').setLock('pessimistic_write')
      .where('r."holdToken" = :token AND r."userId" = :userId AND r."eventId" = :eventId AND r.status = :held', { token, userId, eventId: event.id, held: 'held' })
      .getMany();
    if (!rows.length || rows.some((r) => !r.expiresAt || r.expiresAt.getTime() <= Date.now())) {
      throw new ApiError('HOLD_EXPIRED', 'Your seat hold has expired. Pick your seats again.');
    }
    const lines = await this.holdLines(m, event.id, rows);
    await m.update(SeatReservation, { holdToken: token, userId }, { bookingId, holdToken: null, expiresAt });
    return lines;
  }

  /** Rebuilds priced lines from reservation rows (one line per seat, one per standing area). */
  private async holdLines(m: EntityManager, eventId: string, rows: SeatReservation[]): Promise<BookingItem[]> {
    const sections = await m.find(SeatSection, { where: { eventId } });
    const lines: BookingItem[] = [];
    for (const sec of sections) {
      const mine = rows.filter((r) => r.sectionKey === sec.key).map((r) => r.seatKey).sort();
      if (!mine.length) continue;
      if (sec.kind === 'standing') {
        lines.push({
          sectionId: sec.key, sectionName: sec.name, qty: mine.length, unitPricePaise: sec.pricePaise, standing: true,
          seatKeys: mine, gate: sec.gate, label: seatLabel(sec),
        });
      } else {
        for (const key of mine) {
          const [row, col] = key.split('-').map(Number);
          lines.push({
            sectionId: sec.key, sectionName: sec.name, row, col, qty: 1, unitPricePaise: sec.pricePaise, seatKeys: [key],
            gate: sec.gate, label: seatLabel(sec, row, col),
          });
        }
      }
    }
    return lines;
  }

  // ───────────────────────────── organiser: comp / box-office ─────────────────────────────

  /**
   * Complimentary or box-office (paid at the venue) tickets issued by the
   * organiser to a phone number. Takes stock like a sale; the holder sees the
   * tickets after signing in with that number.
   */
  async issueOffline(input: {
    eventId: string; tierId: string; quantity: number; phone: string; name?: string | null;
    kind: 'comp' | 'box_office'; amountPaise?: number; paymentMode?: string | null; note?: string | null; issuedBy: string;
    /** Admins aren't bound by the event's free comp allowance. */
    byAdmin?: boolean;
  }) {
    return this.ds.transaction(async (m) => {
      const event = await m.findOneByOrFail(EventEntity, { id: input.eventId });
      const tier = await m.createQueryBuilder(Tier, 't').setLock('pessimistic_write')
        .where('t.id = :id AND t."eventId" = :e', { id: input.tierId, e: event.id }).getOne();
      if (!tier) throw new ApiError('VALIDATION_ERROR', 'Unknown ticket type');
      if (tier.passType === 'bundle') throw new ApiError('VALIDATION_ERROR', 'Bundle passes are sold in the app');
      if (!input.byAdmin) {
        // Tickets go out by WhatsApp and inbox with the event's name on them:
        // only for events GatePass has published, and that are still on.
        if (event.status !== 'live' && event.status !== 'postponed') {
          throw new ApiError('VALIDATION_ERROR', event.status === 'draft' ? 'Publish the event before issuing tickets' : `This event is ${event.status}`);
        }
        // A free "box office" ticket is a complimentary one: it must go through
        // the complimentary allowance, not around it.
        if (input.kind === 'box_office' && input.amountPaise === 0 && currentPrice(tier).pricePaise > 0) {
          throw new ApiError('VALIDATION_ERROR', 'Enter the amount collected, or issue these as complimentary tickets', { amountPaise: 'Required' });
        }
      }
      const left = tier.quantity - tier.sold - tier.reserved;
      if (input.quantity > left) throw new ApiError('SOLD_OUT', left > 0 ? `Only ${left} ${tier.name} left` : `${tier.name} is sold out`);
      if (input.kind === 'comp' && !input.byAdmin) {
        // Free comps are capped by the event's terms; beyond that they cost a fee, or need GatePass's approval.
        await m.createQueryBuilder(EventEntity, 'e').setLock('pessimistic_write').where('e.id = :id', { id: event.id }).getOne();
        const terms = commercialOf(event);
        if (terms.compFree != null && terms.compFeePaise === 0) {
          const used = await compsIssued(m, event.id);
          if (used + input.quantity > terms.compFree) {
            const left = Math.max(0, terms.compFree - used);
            throw new ApiError('VALIDATION_ERROR', left > 0
              ? `Only ${left} complimentary ticket${left === 1 ? '' : 's'} left in this event's allowance. Ask GatePass for more.`
              : 'This event\'s complimentary allowance is used up. Ask GatePass for more.', undefined, { code: 'COMP_LIMIT' });
          }
        }
      }
      const unit = currentPrice(tier).pricePaise;
      const total = input.kind === 'comp' ? 0 : input.amountPaise ?? unit * input.quantity;
      const r = await this.issueChannelTickets(m, {
        event, tier, phone: input.phone, name: input.name ?? null, quantity: input.quantity, gateway: input.kind,
        totalPaise: total, listUnitPaise: input.kind === 'box_office' ? unit : undefined, note: input.note ?? null, fromReserved: false,
        attribution: { source: input.kind, ...(input.paymentMode ? { medium: input.paymentMode } : {}), issuedBy: input.issuedBy },
        title: input.kind === 'comp' ? 'You have complimentary tickets' : 'Your tickets are ready',
        fromName: event.organiserId ? (await m.findOne(User, { where: { id: event.organiserId }, select: ['id', 'name'] }))?.name ?? 'The organiser' : 'The organiser',
      });
      return { bookingId: r.booking.id, bookingCode: r.booking.code, userId: r.userId, totalPaise: total };
    });
  }

  /**
   * Issues tickets sold outside the app's checkout (comp, box office, B2B) to
   * a phone number: confirmed booking, tickets with fresh signed QRs, and an
   * inbox notification. Stock moves from held (`fromReserved`) or free to sold.
   * Caller holds the tier row lock.
   */
  async issueChannelTickets(m: EntityManager, input: {
    event: EventEntity; tier: Tier; phone: string; name: string | null; quantity: number; gateway: 'comp' | 'box_office' | 'b2b';
    totalPaise: number; note: string | null; fromReserved: boolean; attribution: Record<string, string>; title: string;
    /** Box office only: the list price per ticket at issue time. */
    listUnitPaise?: number;
    /** Who the WhatsApp message says the tickets are from. */
    fromName: string;
  }) {
    const { event, tier } = input;
    let user = await m.findOne(User, { where: { phone: input.phone, deletedAt: IsNull() } });
    const hasApp = !!user && (await usedApp(m, user));
    if (!user) user = await m.save(m.create(User, { phone: input.phone, name: input.name }));
    const id = randomUUID();
    const b = await m.save(m.create(Booking, {
      id, code: bookingCode(), userId: user.id, eventId: event.id, status: 'confirmed',
      basePaise: input.totalPaise, discountPaise: 0, offerDiscountPaise: 0, promoDiscountPaise: 0, promoCodeId: null, feePaise: 0, taxPaise: 0,
      gst: {}, billingState: null, totalPaise: input.totalPaise, coinsPaise: 0, payablePaise: input.totalPaise,
      gateway: input.gateway, orderRef: '', txnId: `${input.gateway}_${id}`, idempotencyKey: null,
      failureReason: input.note,
      items: [{
        tierId: tier.id, tierName: tier.name, qty: input.quantity, unitPricePaise: Math.round(input.totalPaise / input.quantity), sessionId: tier.sessionId,
        ...(input.listUnitPaise != null ? { listUnitPaise: input.listUnitPaise } : {}),
      }],
      attribution: input.attribution,
      expiresAt: new Date(), confirmedAt: new Date(),
    }));
    if (input.fromReserved) {
      await m.createQueryBuilder().update(Tier).set({ reserved: () => `GREATEST("reserved" - ${input.quantity}, 0)`, sold: () => `"sold" + ${input.quantity}` })
        .where('id = :id', { id: tier.id }).execute();
    } else {
      await m.increment(Tier, { id: tier.id }, 'sold', input.quantity);
    }
    await this.issueTickets(m, b, event);
    await notify(m, user.id, 'booking', input.title, `${input.quantity} × ${tier.name} for ${event.title}. Booking ${b.code}.`, { bookingId: b.id, eventId: event.id });
    await queueTicketWhatsApp(m, { phone: input.phone, hasApp, fromName: input.fromName, quantity: input.quantity, event, openId: b.id });
    return { booking: b, userId: user.id };
  }

  // ───────────────────────────── seat holds (booking/seat-reserve) ─────────────────────────────

  /** Holds seats / standing places before checkout; replaces the user's previous hold for the event. */
  async holdSeats(userId: string, eventId: string, items: BookItemInput[]) {
    if ((await this.kv.incr(`rl:hold:user:${userId}`, 60)) > 30) {
      throw new ApiError('RATE_LIMITED', 'Too many seat changes. Wait a minute and try again.');
    }
    try {
      return await this.ds.transaction(async (m) => {
        const event = await this.bookableEvent(m, eventId);
        if (!event.hasSeatMap) throw new ApiError('VALIDATION_ERROR', 'This event has no seat map');
        await m.createQueryBuilder(User, 'u').setLock('pessimistic_write').where('u.id = :userId', { userId }).getOneOrFail();
        await m.createQueryBuilder().delete().from(SeatReservation)
          .where('"userId" = :userId AND "eventId" = :eventId AND "holdToken" IS NOT NULL', { userId, eventId }).execute();
        const lines = await this.seatLines(m, event, items);
        if (!lines.length) throw new ApiError('VALIDATION_ERROR', 'Choose your seats');
        const token = randomBytes(18).toString('base64url');
        const expiresAt = new Date(Date.now() + config().seatHoldSec * 1000);
        await this.claimSeats(m, event.id, lines, { bookingId: null, holdToken: token, userId, expiresAt });
        return holdView(token, expiresAt, lines);
      });
    } catch (err) {
      const e = err as { code?: string; constraint?: string };
      if (e?.code === PG_UNIQUE_VIOLATION && e.constraint === 'uq_seat_reservation') {
        throw new ApiError('SOLD_OUT', 'One of those seats was just taken. Pick another.');
      }
      throw err;
    }
  }

  /** The user's live hold for an event (to resume after leaving the screen). */
  async activeHold(userId: string, eventId: string) {
    const rows = await this.ds.getRepository(SeatReservation).createQueryBuilder('r')
      .where('r."userId" = :userId AND r."eventId" = :eventId AND r."holdToken" IS NOT NULL AND r.status = :held AND r."expiresAt" > now()', { userId, eventId, held: 'held' })
      .getMany();
    if (!rows.length) return { reservation: null };
    const token = rows[0].holdToken!;
    const mine = rows.filter((r) => r.holdToken === token);
    const lines = await this.holdLines(this.ds.manager, eventId, mine);
    return { reservation: holdView(token, mine[0].expiresAt!, lines) };
  }

  async releaseHold(userId: string, token: string) {
    const r = await this.ds.getRepository(SeatReservation).delete({ holdToken: token, userId, status: 'held' });
    return { released: r.affected ?? 0 };
  }

  // ───────────────────────────── pay (process-order / webhook) ─────────────────────────────

  async processOrder(userId: string, bookingId: string, orderRef: string, payload: Record<string, unknown>) {
    const repo = this.ds.getRepository(Booking);
    const b = await repo.findOne({ where: { id: bookingId, userId } }).catch(() => null);
    if (!b) throw new ApiError('NOT_FOUND', 'Booking not found');
    if (b.status === 'confirmed') return this.confirmedView(b.id);
    if (b.payablePaise === 0) throw new ApiError('VALIDATION_ERROR', 'Nothing to pay for this booking');
    if (b.orderRef !== orderRef) throw new ApiError('VALIDATION_ERROR', 'Order reference does not match');
    if (b.status === 'refund_pending' || b.status === 'refunded') {
      throw new ApiError('PAYMENT_FAILED', 'This booking could not be completed; your payment is being returned');
    }

    // Verified with the gateway the booking was made with (it may not be today's PAYMENT_GATEWAY).
    const gw = this.gatewayFor(b.gateway);
    if (!gw) {
      this.log.error(`Booking ${b.id} was made with ${b.gateway}, whose credentials are no longer set`);
      throw new ApiError('SERVER_ERROR', 'Could not confirm payment yet. If you were charged, your tickets will appear shortly.');
    }
    let result;
    try {
      result = await gw.verifyClientPayment({ id: b.id, orderRef: b.orderRef, totalPaise: b.payablePaise }, payload ?? {});
    } catch (e) {
      this.log.error(`verify failed for ${b.id}: ${(e as Error).message}`);
      throw new ApiError('SERVER_ERROR', 'Could not confirm payment yet. If you were charged, your tickets will appear shortly.');
    }
    if (!result.ok && result.pending) {
      // Paid but not confirmed by the bank yet (YouPI): keep the booking and let the app ask again.
      throw new ApiError('PAYMENT_PENDING', result.reason);
    }
    if (!result.ok) {
      this.log.warn(`Payment verification failed booking=${b.id}: ${result.reason}`);
      await this.fail(b.id, result.reason);
      throw new ApiError('PAYMENT_FAILED', result.reason);
    }
    await this.confirm(b.id, result.paymentId);
    // A webhook may have settled it at the same moment (e.g. sold out → payment returned): say what really happened.
    const after = await repo.findOne({ where: { id: b.id }, select: ['id', 'status'] });
    if (after?.status !== 'confirmed') {
      throw new ApiError('PAYMENT_FAILED', after?.status === 'refund_pending' || after?.status === 'refunded'
        ? 'This booking could not be completed; your payment is being returned'
        : 'This booking could not be completed');
    }
    return this.confirmedView(b.id);
  }

  /** User backed out of checkout (cancel/failure in the SDK): release stock now. */
  async cancel(userId: string, bookingId: string) {
    const b = await this.ds.getRepository(Booking).findOne({ where: { id: bookingId, userId } }).catch(() => null);
    if (!b) throw new ApiError('NOT_FOUND', 'Booking not found');
    if (b.status === 'pending') {
      await this.fail(b.id, 'Cancelled by user');
      // YouPI serves one payer per UPI ID at a time: free the slot for the next person now.
      const gw = this.gatewayFor(b.gateway);
      if (gw instanceof YouPiGateway && b.orderRef) void gw.client.cancel(b.orderRef);
    }
    return { bookingStatus: b.status === 'pending' ? 'failed' : b.status };
  }

  /**
   * Confirms a paid booking exactly once. Idempotent on booking + payment id.
   * If the hold had already lapsed, stock is re-acquired; if that is impossible
   * the payment is refunded.
   */
  async confirm(bookingId: string, paymentId: string): Promise<void> {
    let refund: { paymentId: string; amount: number; gateway: string } | null = null;
    await this.ds.transaction(async (m) => {
      const b = await m.createQueryBuilder(Booking, 'b').setLock('pessimistic_write').where('b.id = :id', { id: bookingId }).getOne();
      if (!b) throw new ApiError('NOT_FOUND', 'Booking not found');
      if (b.status === 'confirmed') return;
      if (b.status === 'refund_pending' || b.status === 'refunded') return;

      const other = await m.findOne(Booking, { where: { txnId: paymentId, id: Not(b.id) } });
      if (other) throw new ApiError('CONFLICT', 'Payment already used for another booking');

      const event = await m.findOneOrFail(EventEntity, { where: { id: b.eventId } });
      const stillHeld = b.status === 'pending';
      // Stock and coins are taken inside a savepoint: if any line can't be had,
      // every line taken before it is put back (no phantom "sold" tickets or
      // seats left behind by a booking that ends up refunded).
      const problem = await this.takeForConfirm(m, b, stillHeld);
      if (problem) {
        // A live hold that could not be turned into a sale still has stock reserved: return it.
        if (stillHeld) await this.releaseHeld(m, b);
        else await this.releaseExtras(m, b);
        b.status = 'refund_pending';
        b.txnId = paymentId;
        b.failureReason = problem;
        await m.save(b);
        refund = { paymentId, amount: b.payablePaise, gateway: b.gateway };
        return;
      }

      b.status = 'confirmed';
      b.txnId = paymentId;
      b.confirmedAt = new Date();
      b.failureReason = null;
      await m.save(b);
      await this.issueTickets(m, b, event);
      await m.update(PromoRedemption, { bookingId: b.id }, { status: 'used' });
      const approvalIds = b.items.map((i) => i.approvalRequestId).filter((x): x is string => !!x);
      if (approvalIds.length) await m.update(ApprovalRequest, { id: In(approvalIds) }, { status: 'booked', bookingId: b.id });
      await issueBookingVouchers(m, b);
      const cashbackPct = config().pricing.coinsCashbackPct;
      const net = b.basePaise - b.discountPaise;
      if (cashbackPct > 0 && net > 0) {
        const cb = Math.floor((net * cashbackPct) / 100 / 100) * 100; // whole coins
        if (cb > 0) await m.insert(WalletEntry, { userId: b.userId, amountPaise: cb, kind: 'cashback', bookingId: b.id, note: `Cashback on ${b.code}` });
      }
      const qty = b.items.reduce((n, i) => n + (i.qty ?? 1), 0);
      await notify(m, b.userId, 'booking', 'Booking confirmed', `${qty} ticket${qty === 1 ? '' : 's'} for ${event.title}. Booking ${b.code}.`, {
        bookingId: b.id, eventId: event.id,
      });
    });

    if (refund) {
      const r = refund as { paymentId: string; amount: number; gateway: string };
      // Claimed for two minutes: the retry job leaves this booking alone meanwhile.
      await this.kv.setNx(`refund:first:${bookingId}`, '1', REFUND_RETRY_MIN_AGE_SEC).catch(() => false);
      const sent = await this.sendRefund(bookingId, r.gateway, r.paymentId, r.amount);
      if (sent !== 'already') await this.afterRefundAttempt(bookingId, sent === 'returned' ? null : sent.failed);
      throw new ApiError('PAYMENT_FAILED', 'Tickets sold out while you were paying. Your payment will be returned.');
    }
  }

  /**
   * Asks the booking's own gateway to send the payment back (only ever for a
   * booking that took money but could not be ticketed; GatePass gives no
   * refunds otherwise). 'returned': this call marked the booking returned;
   * 'already': someone else had (nothing to tell anyone); else why it failed.
   * One attempt per booking at a time (a short claim).
   */
  private async sendRefund(bookingId: string, gatewayName: string, paymentId: string, amount: number): Promise<'returned' | 'already' | { failed: string }> {
    const gw = this.gatewayFor(gatewayName);
    if (!gw) {
      this.log.error(`PAYMENT TO RETURN booking=${bookingId} payment=${paymentId}: ${gatewayName} credentials are not set on this server`);
      return { failed: `${gatewayName} is not set up on this server` };
    }
    const claim = `refund:claim:${bookingId}`;
    if (!(await this.kv.setNx(claim, '1', 120).catch(() => true))) return 'already';
    try {
      try {
        await gw.refund(paymentId, amount);
      } catch (e) {
        const why = (e as Error).message || 'refund failed';
        // The gateway already has it (our record of an earlier success was lost).
        if (!/fully refunded|already.*refund/i.test(why)) {
          this.log.error(`PAYMENT TO RETURN booking=${bookingId} payment=${paymentId}: ${why}`);
          return { failed: why };
        }
      }
      const r = await this.ds.getRepository(Booking).update({ id: bookingId, status: 'refund_pending' }, { status: 'refunded' });
      return r.affected ? 'returned' : 'already';
    } finally {
      await this.kv.del(claim).catch(() => undefined);
    }
  }

  /**
   * After the first attempt to return a payment: the buyer is told either
   * way, and when it failed every GatePass admin gets a notice with what is
   * needed to do it by hand (UPI has no refund API; Razorpay and Cashfree are
   * retried by [retryRefunds] while their credentials are set).
   */
  private async afterRefundAttempt(bookingId: string, failure: string | null) {
    try {
      await this.ds.transaction(async (m) => {
        const b = await m.findOneBy(Booking, { id: bookingId });
        if (!b) return;
        const event = await m.findOne(EventEntity, { where: { id: b.eventId }, select: ['id', 'title'] });
        const amount = `₹${(b.payablePaise / 100).toLocaleString('en-IN', { minimumFractionDigits: b.payablePaise % 100 ? 2 : 0 })}`;
        await notify(m, b.userId, 'booking', failure ? 'Sold out: your money is being returned' : 'Sold out: your payment was returned',
          `${event?.title ?? 'The event'} sold out while you were paying, so no tickets could be issued. ${amount} ${failure ? 'is being returned' : 'has been returned'} to the account you paid from (booking ${b.code}).`,
          { bookingId: b.id, eventId: b.eventId });
        if (!failure) return;
        // Only promise a retry that will happen: a refund API whose credentials are set.
        const retried = this.gateways.refundable().includes(b.gateway);
        const where = b.gateway === 'cashfree' ? 'Cashfree' : b.gateway === 'razorpay' ? 'Razorpay' : null;
        const byHand = where
          ? `Return it from the ${where} dashboard (its keys are not set on this server, so it can't be retried automatically).`
          : 'Send this amount back to the buyer by UPI.';
        const admins = await m.createQueryBuilder(User, 'u')
          .where(`u."deletedAt" IS NULL AND (u.role = 'admin' OR u."extraRoles" ? 'admin')`).select(['u.id']).getMany();
        for (const a of admins) {
          await notify(m, a.id, 'booking', retried ? 'Payment return failed, retrying' : 'Payment to return by hand',
            `Booking ${b.code} · ${amount} · payment ${b.txnId ?? '?'} (${event?.title ?? 'event'}): sold out while paying, no tickets issued. `
            + (retried ? `The return is retried automatically for two days; if this booking still shows "refund pending" after that, return it from the ${where} dashboard.` : byHand),
            { bookingId: b.id, eventId: b.eventId });
        }
      });
    } catch (e) {
      this.log.error(`Could not record payment-return notices for ${bookingId}: ${(e as Error).message}`);
    }
  }

  /**
   * Tries again to return payments for bookings that could not be ticketed and
   * whose first return failed (gateway down, timeout). Every gateway with a
   * refund API whose credentials are set (Razorpay, Cashfree), each booking
   * through its own gateway; for two days, and not within [minAgeSec] of the
   * first attempt (so the two never race).
   */
  async retryRefunds(limit = 20, minAgeSec = REFUND_RETRY_MIN_AGE_SEC): Promise<number> {
    const gateways = this.gateways.refundable();
    if (!gateways.length) return 0;
    const due = await this.ds.getRepository(Booking).find({
      where: { status: 'refund_pending', gateway: In(gateways), txnId: Not(IsNull()), createdAt: MoreThan(new Date(Date.now() - 2 * 86_400_000)) },
      select: ['id', 'txnId', 'payablePaise', 'userId', 'code', 'eventId', 'gateway'],
      order: { createdAt: 'ASC' },
      take: limit,
    });
    let done = 0;
    for (const b of due) {
      if (minAgeSec > 0 && (await this.kv.get(`refund:first:${b.id}`).catch(() => null))) continue; // the first attempt is too recent
      if ((await this.sendRefund(b.id, b.gateway, b.txnId!, b.payablePaise)) !== 'returned') continue;
      done++;
      await this.ds.transaction((m) => notify(m, b.userId, 'booking', 'Your payment was returned',
        `Your payment for booking ${b.code} has been returned to the account you paid from.`, { bookingId: b.id, eventId: b.eventId })).catch(() => undefined);
    }
    if (done) this.log.log(`Returned ${done} payment(s) on retry`);
    return done;
  }

  /**
   * Takes what a paid booking needs: its stock (the live hold, or fresh stock
   * if the hold lapsed) and, for a lapsed booking, the coins that were handed
   * back when it lapsed. All or nothing. Returns why it failed, or null.
   */
  private async takeForConfirm(m: EntityManager, b: Booking, stillHeld: boolean): Promise<string | null> {
    try {
      await m.transaction(async (sp) => {
        const ok = stillHeld ? await this.commitHeldStock(sp, b) : await this.reacquireStock(sp, b);
        if (!ok) throw new ConfirmBlocked('Sold out after hold expired');
        if (!stillHeld && !(await this.respendCoins(sp, b))) throw new ConfirmBlocked('Coins used on this booking were spent elsewhere');
        // A request-to-book approval buys once: if another of this person's
        // orders for it was paid first, this payment goes back.
        const approvalIds = b.items.map((i) => i.approvalRequestId).filter((x): x is string => !!x);
        if (approvalIds.length) {
          const reqs = await sp.createQueryBuilder(ApprovalRequest, 'r').setLock('pessimistic_write').where('r.id IN (:...ids)', { ids: approvalIds }).getMany();
          if (reqs.some((r) => r.status === 'booked' && r.bookingId !== b.id)) throw new ConfirmBlocked('This approved request was already used for another order');
        }
      });
      return null;
    } catch (e) {
      if (e instanceof ConfirmBlocked) return e.message;
      throw e;
    }
  }

  /**
   * A booking that was cancelled or expired got its coins back. If it is paid
   * after all (late bank confirmation, or paying in a checkout left open after
   * Cancel), the coins are taken again: otherwise the buyer keeps both the
   * discount and the coins. False when the wallet no longer covers them.
   */
  private async respendCoins(m: EntityManager, b: Booking): Promise<boolean> {
    if (b.coinsPaise <= 0) return true;
    const refunded = await m.findOneBy(WalletEntry, { bookingId: b.id, kind: 'refund' });
    if (!refunded) return true;
    await m.createQueryBuilder(User, 'u').setLock('pessimistic_write').where('u.id = :id', { id: b.userId }).getOne();
    const row = await m.createQueryBuilder(WalletEntry, 'w').select('COALESCE(SUM(w."amountPaise"),0)', 'n')
      .where('w."userId" = :id', { id: b.userId }).getRawOne<{ n: string }>();
    if (Number(row?.n ?? 0) < b.coinsPaise) return false;
    // Undo the hand-back: the original spend stands again.
    await m.delete(WalletEntry, { id: refunded.id });
    return true;
  }

  private async commitHeldStock(m: EntityManager, b: Booking) {
    for (const it of b.items) {
      if (it.tierId) {
        await m.createQueryBuilder().update(Tier)
          .set({ reserved: () => `reserved - ${Number(it.qty)}`, sold: () => `sold + ${Number(it.qty)}` })
          .where('id = :id', { id: it.tierId }).execute();
      }
    }
    if (b.items.some((i) => i.sectionId)) {
      const res = await m.update(SeatReservation, { bookingId: b.id, status: 'held' }, { status: 'sold', expiresAt: null });
      const want = b.items.filter((i) => i.sectionId).reduce((n, i) => n + seatKeysOf(i).length, 0);
      if ((res.affected ?? 0) !== want) return false;
    }
    return true;
  }

  private async reacquireStock(m: EntityManager, b: Booking) {
    for (const it of b.items) {
      if (it.tierId) {
        const r = await m.createQueryBuilder().update(Tier)
          .set({ sold: () => `sold + ${Number(it.qty)}` })
          .where('id = :id AND quantity - sold - reserved >= :q', { id: it.tierId, q: Number(it.qty) })
          .execute();
        if (!r.affected) return false;
      } else {
        for (const seatKey of seatKeysOf(it)) {
          await m.delete(SeatReservation, {
            eventId: b.eventId, sectionKey: it.sectionId, seatKey, status: 'held', expiresAt: LessThan(new Date()),
          });
          const r = await m.createQueryBuilder().insert().into(SeatReservation)
            .values({ eventId: b.eventId, sectionKey: it.sectionId!, seatKey, bookingId: b.id, status: 'sold', expiresAt: null })
            .orIgnore().returning('id').execute();
          if (!(r.raw as unknown[]).length) return false;
        }
      }
    }
    return true;
  }

  private async issueTickets(m: EntityManager, b: Booking, event: EventEntity) {
    const tiers = await m.find(Tier, { where: { id: In(b.items.filter((i) => i.tierId).map((i) => i.tierId!)) } });
    const sessIds = [
      ...tiers.map((t) => t.sessionId).filter((x): x is string => !!x),
      ...b.items.flatMap((i) => i.sessionIds ?? []),
    ];
    const sessions = sessIds.length ? await m.findBy(EventSession, { id: In(sessIds) }) : [];
    for (const it of b.items) {
      const qty = it.qty ?? 1;
      const tier = tiers.find((t) => t.id === it.tierId);
      if (it.sessionIds?.length) {
        // Bundle: one ticket per chosen night, each valid only for its show.
        for (const sid of it.sessionIds) {
          const sess = sessions.find((x) => x.id === sid)!;
          const id = randomUUID();
          await m.insert(Ticket, {
            id, bookingId: b.id, ownerUserId: b.userId, eventId: event.id, tierId: it.tierId ?? null,
            sessionId: sid, passType: 'bundle', validFrom: null, validTo: null,
            eventTitle: event.title, venueName: sess.venueName, startDate: sess.startsAt,
            tierName: it.tierName ?? '', seatLabel: sess.label ?? null,
            qrToken: signTicketQr(id, event.id), status: 'active',
            quantity: qty, entriesUsed: 0, entriesTotal: qty * (tier?.entryPerTicket ?? 1), entryPerTicket: tier?.entryPerTicket ?? 1,
          });
        }
        continue;
      }
      const sess = sessions.find((x) => x.id === tier?.sessionId);
      const perTicket = tier?.entryPerTicket ?? 1;
      if (tier?.passType === 'season' && tier.validFrom && tier.validTo) {
        // A season pass is one ticket per day, each with its own QR that works
        // only on its day (docs/09 #24). Any day can be passed on by itself,
        // and a day that has been used can't admit anyone else. Days already
        // over when the pass is bought get no ticket.
        const days = seasonDays(tier.validFrom, tier.validTo);
        const today = istDate(new Date());
        const startsAt = sess?.startsAt ?? event.startDate;
        const time = startsAt ? new Date(startsAt.getTime() + 330 * 60_000).toISOString().slice(11, 19) : '00:00:00';
        for (let d = 0; d < days.length; d++) {
          if (days[d] < today) continue;
          const id = randomUUID();
          await m.insert(Ticket, {
            id, bookingId: b.id, ownerUserId: b.userId, eventId: event.id, tierId: tier.id,
            sessionId: sess?.id ?? null, passType: 'season', validFrom: days[d], validTo: days[d],
            eventTitle: event.title, venueName: sess?.venueName ?? event.venueName,
            startDate: new Date(`${days[d]}T${time}+05:30`),
            tierName: it.tierName ?? '', seatLabel: `Day ${d + 1} of ${days.length}`,
            qrToken: signTicketQr(id, event.id), status: 'active',
            quantity: qty, entriesUsed: 0, entriesTotal: qty * perTicket, entryPerTicket: perTicket,
          });
        }
        continue;
      }
      const id = randomUUID();
      await m.insert(Ticket, {
        id, bookingId: b.id, ownerUserId: b.userId, eventId: event.id, tierId: it.tierId ?? null,
        sessionId: sess?.id ?? null, passType: 'single', validFrom: null, validTo: null,
        eventTitle: event.title, venueName: sess?.venueName ?? event.venueName, startDate: sess?.startsAt ?? event.startDate,
        tierName: it.tierName ?? it.sectionName ?? '',
        seatLabel: it.label ?? (it.sectionId ? `${it.sectionName} · Row ${it.row! + 1} Seat ${it.col! + 1}` : null),
        qrToken: signTicketQr(id, event.id), status: 'active',
        quantity: qty, entriesUsed: 0, entriesTotal: qty * perTicket,
        entryPerTicket: perTicket,
      });
    }
  }

  private async confirmedView(bookingId: string) {
    // A season pass's day tickets are made in one transaction (same createdAt): keep them in day order.
    const tickets = await this.ds.getRepository(Ticket).find({ where: { bookingId }, order: { createdAt: 'ASC', validFrom: 'ASC', startDate: 'ASC' } });
    return {
      bookingStatus: 'confirmed',
      tickets: tickets.map((t) => ({
        id: t.id, qrToken: t.qrToken, tierName: t.tierName, seatLabel: t.seatLabel,
        quantity: t.quantity, entryTotal: t.entriesTotal,
        eventTitle: t.eventTitle, venueName: t.venueName,
        startDate: t.startDate ? t.startDate.toISOString() : null, status: t.status,
      })),
      invoiceUrl: invoiceUrl(bookingId),
    };
  }

  // ───────────────────────────── release ─────────────────────────────

  /** Marks a pending booking failed and returns its stock. No-op otherwise. */
  async fail(bookingId: string, reason: string, status: 'failed' | 'expired' = 'failed') {
    await this.ds.transaction(async (m) => {
      const b = await m.createQueryBuilder(Booking, 'b').setLock('pessimistic_write').where('b.id = :id', { id: bookingId }).getOne();
      if (!b || b.status !== 'pending') return;
      await this.releaseHeld(m, b);
      b.status = status;
      b.failureReason = reason;
      await m.save(b);
    });
  }

  private async releaseHeld(m: EntityManager, b: Booking) {
    for (const it of b.items) {
      if (it.tierId) {
        await m.createQueryBuilder().update(Tier)
          .set({ reserved: () => `GREATEST(reserved - ${Number(it.qty)}, 0)` })
          .where('id = :id', { id: it.tierId }).execute();
      }
    }
    await m.delete(SeatReservation, { bookingId: b.id, status: 'held' });
    await this.releaseExtras(m, b);
  }

  /** Returns a held promo use and any coins spent on a booking that won't complete. */
  private async releaseExtras(m: EntityManager, b: Booking) {
    await m.update(PromoRedemption, { bookingId: b.id, status: 'held' }, { status: 'released' });
    const spent = await m.findOneBy(WalletEntry, { bookingId: b.id, kind: 'spend' });
    const refunded = await m.findOneBy(WalletEntry, { bookingId: b.id, kind: 'refund' });
    if (spent && !refunded) {
      await m.insert(WalletEntry, { userId: b.userId, amountPaise: -spent.amountPaise, kind: 'refund', bookingId: b.id, note: `Refund for ${b.code}` });
    }
  }

  /** Releases stock held by unpaid bookings past their hold time. */
  /**
   * Expires unpaid bookings past their hold. Cashfree bookings are asked
   * about first (bounded like the B2B sweep: at most 20 per run, 4 at a time,
   * 5 s per call, nothing new after 10 s, one sweep at a time across
   * instances): paid → confirmed; a payment in flight, or Cashfree
   * unreachable → looked at again in five minutes, but never past an hour
   * after the hold (a later success is returned).
   */
  async expireStaleBookings(limit = 200): Promise<number> {
    const now = Date.now();
    const stale = await this.ds.getRepository(Booking).find({
      where: { status: 'pending', expiresAt: LessThan(new Date(now)) },
      select: ['id', 'gateway', 'orderRef', 'payablePaise', 'expiresAt'],
      order: { expiresAt: 'ASC' },
      take: limit,
    });
    const cfGw = this.gatewayFor('cashfree');
    const isCf = (b: Booking) => b.gateway === 'cashfree' && !!b.orderRef && cfGw instanceof CashfreeGateway;
    let n = 0;
    for (const s of stale.filter((b) => !isCf(b))) {
      await this.fail(s.id, 'Payment window expired', 'expired');
      n++;
    }
    const cf = stale.filter(isCf);
    if (cf.length && !this.expiringCf) {
      this.expiringCf = true;
      try {
        await withSweepLock(this.ds, SWEEP_LOCK.bookingExpiry, async () => {
          for (const [id, at] of this.cfRecheckAt) if (at <= now) this.cfRecheckAt.delete(id);
          const client = (cfGw as CashfreeGateway).client.withTimeout(5_000);
          const batch = cf.filter((b) => !this.cfRecheckAt.has(b.id)).slice(0, 20);
          await boundedEach(batch, { concurrency: 4, budgetMs: 10_000 }, async (b) => {
            const overdue = now - b.expiresAt.getTime() > IN_FLIGHT_CAP_MS;
            const r = await client.check(b.orderRef, b.payablePaise).catch(() => null);
            if (r?.ok) {
              await this.confirm(b.id, cashfreePaymentId(b.orderRef, r.paymentId)).catch((e) => {
                if (!(e instanceof ApiError)) throw e;
              });
              return;
            }
            if ((!r || r.inFlight) && !overdue) {
              this.cfRecheckAt.set(b.id, now + 5 * 60_000);
              return;
            }
            await this.fail(b.id, 'Payment window expired', 'expired');
            this.cfRecheckAt.delete(b.id);
            n++;
          });
        });
      } finally {
        this.expiringCf = false;
      }
    }
    await this.ds.createQueryBuilder().delete().from(SeatReservation)
      .where('"holdToken" IS NOT NULL AND status = :held AND "expiresAt" < now()', { held: 'held' }).execute();
    if (n) this.log.log(`Expired ${n} unpaid booking(s)`);
    return n;
  }

  private expiringCf = false;
  /** Cashfree bookings to leave alone until then (a payment in flight, or Cashfree unreachable). */
  private readonly cfRecheckAt = new Map<string, number>();

  /**
   * Webhook entry point: confirm by gateway order id. [gateway] is the
   * gateway whose signed webhook this is: only that gateway's bookings match.
   */
  async confirmByOrderRef(orderRef: string, paymentId: string, amountPaise: number, gateway?: string) {
    const b = await this.ds.getRepository(Booking).findOne({ where: { orderRef, ...(gateway ? { gateway } : {}) } });
    if (!b) {
      this.log.warn(`Webhook for unknown order ${orderRef}`);
      return;
    }
    if (amountPaise !== b.payablePaise) {
      this.log.error(`Webhook amount mismatch booking=${b.id} paid=${amountPaise} expected=${b.payablePaise}`);
      return;
    }
    await this.confirm(b.id, paymentId).catch((e) => {
      if (!(e instanceof ApiError)) throw e;
      this.log.warn(`Webhook confirm for ${b.id}: ${e.message}`);
    });
  }
}
