import { EntityManager } from 'typeorm';
import { B2bOrder, Booking, DEFAULT_COMMERCIAL, EventCommercial, EventEntity } from '../db/entities';
import { In } from 'typeorm';

/** The event's commercial terms with defaults filled in. */
export function commercialOf(e: Pick<EventEntity, 'commercial'>): EventCommercial {
  return { ...DEFAULT_COMMERCIAL, ...(e.commercial ?? {}) };
}

const pct = (amount: number, p: number) => Math.round((amount * p) / 100);
const qtyOf = (b: Booking) => b.items.reduce((n, i) => n + (i.qty ?? 1), 0);
/** List price × tickets of a box-office booking (0 when it was issued before list prices were kept). */
const listValueOf = (b: Booking) => b.items.reduce((n, i) => n + (i.listUnitPaise ?? 0) * (i.qty ?? 1), 0);

/** Channels that don't go through the customer app's checkout. */
export const OFFLINE_GATEWAYS = ['comp', 'box_office', 'b2b'];

/** Comps already issued for an event (tickets). */
export async function compsIssued(m: EntityManager, eventId: string): Promise<number> {
  // Summed in the database: this runs while the ticket type and event rows are
  // locked (issuing a comp), so it must not pull every comp booking into memory.
  const r = await m.query(
    `SELECT COALESCE(SUM(COALESCE((i->>'qty')::int, 1)), 0)::int AS n
       FROM bookings b CROSS JOIN LATERAL jsonb_array_elements(b.items) AS i
      WHERE b."eventId" = $1 AND b.gateway = 'comp' AND b.status = 'confirmed'`,
    [eventId],
  ) as { n: number }[];
  return Number(r[0]?.n ?? 0);
}

/**
 * End-of-event settlement between the organiser and GatePass, per channel.
 *  - Online: GatePass collected the money; it pays the organiser the ticket
 *    revenue less commission (booking fees and their GST stay with GatePass)
 *    and less any booking fees the organiser chose to absorb.
 *  - Box office, B2B, extra comps: the organiser (or distributor) collected
 *    the money, so the organiser owes GatePass the commission.
 */
export async function eventSettlement(m: EntityManager, e: EventEntity) {
  const terms = commercialOf(e);
  const bookings = await m.find(Booking, {
    where: { eventId: e.id, status: 'confirmed' },
    select: ['id', 'gateway', 'basePaise', 'discountPaise', 'feePaise', 'absorbedFeePaise', 'totalPaise', 'items'],
  });
  const by = (g: (b: Booking) => boolean) => bookings.filter(g);
  const online = by((b) => !OFFLINE_GATEWAYS.includes(b.gateway));
  const box = by((b) => b.gateway === 'box_office');
  const comps = by((b) => b.gateway === 'comp');
  const b2b = by((b) => b.gateway === 'b2b');

  const onlineRevenue = online.reduce((n, b) => n + Math.max(0, b.basePaise - b.discountPaise), 0);
  const onlineCommission = pct(onlineRevenue, terms.commissionPct);
  const bookingFees = online.reduce((n, b) => n + b.feePaise, 0);
  // Booking fees the organiser chose to absorb (customer paid none): off their payout.
  const absorbedFees = online.reduce((n, b) => n + (b.absorbedFeePaise ?? 0), 0);
  const boxRevenue = box.reduce((n, b) => n + b.totalPaise, 0);
  // Commission is charged on the higher of what was typed and the ticket's
  // list price (docs/09 #22): a door discount is the organiser's to give, but
  // it doesn't lower GatePass's share. Older rows carry no list price.
  const boxCommissionBase = box.reduce((n, b) => n + Math.max(b.totalPaise, listValueOf(b)), 0);
  const boxCommission = pct(boxCommissionBase, terms.boxOfficePct);
  const compTickets = comps.reduce((n, b) => n + qtyOf(b), 0);
  const chargeableComps = terms.compFree == null ? 0 : Math.max(0, compTickets - terms.compFree);
  const compFees = chargeableComps * terms.compFeePaise;
  const b2bValue = b2b.reduce((n, b) => n + b.totalPaise, 0);
  const b2bCommission = pct(b2bValue, terms.b2bPct);
  // Booking fees B2B sellers paid with their orders: the distributor collected them for GatePass.
  const b2bOrders = await m.find(B2bOrder, { where: { eventId: e.id, status: In(['paid', 'issued_unpaid']) }, select: ['id', 'feePaise'] });
  const b2bFees = b2bOrders.reduce((n, o) => n + (o.feePaise ?? 0), 0);

  const gatepassPaysOrganiser = onlineRevenue - onlineCommission - absorbedFees;
  const organiserPaysGatepass = boxCommission + compFees + b2bCommission;
  return {
    terms,
    online: {
      tickets: online.reduce((n, b) => n + qtyOf(b), 0), revenuePaise: onlineRevenue, commissionPaise: onlineCommission,
      bookingFeesPaise: bookingFees,
      /** Booking fees (+ GST) the organiser absorbed instead of the customer. */
      absorbedFeesPaise: absorbedFees,
    },
    boxOffice: {
      tickets: box.reduce((n, b) => n + qtyOf(b), 0), revenuePaise: boxRevenue,
      /** What the commission is charged on: per booking, the higher of the amount typed and list price × tickets. */
      commissionBasePaise: boxCommissionBase,
      commissionPaise: boxCommission,
    },
    comps: { tickets: compTickets, free: terms.compFree, chargeable: chargeableComps, feesPaise: compFees },
    b2b: {
      tickets: b2b.reduce((n, b) => n + qtyOf(b), 0),
      /** What the distributor owes the organiser (B2B rate × tickets). */
      distributorOwesOrganiserPaise: b2bValue,
      commissionPaise: b2bCommission,
      /** Booking fees paid by B2B sellers (the distributor owes these to GatePass). */
      bookingFeesPaise: b2bFees,
    },
    /** GatePass's total earnings from this event (commissions + fees + booking fees). */
    gatepassEarningsPaise: onlineCommission + bookingFees + absorbedFees + boxCommission + compFees + b2bCommission + b2bFees,
    gatepassPaysOrganiserPaise: gatepassPaysOrganiser,
    organiserPaysGatepassPaise: organiserPaysGatepass,
    /** Positive: GatePass transfers this to the organiser. Negative: the organiser owes GatePass. */
    netToOrganiserPaise: gatepassPaysOrganiser - organiserPaysGatepass,
  };
}
