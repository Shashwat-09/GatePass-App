import { CheckIn, EventSession, Ticket } from '../../src/db/entities';
import { auth, bootApp, Ctx, eventBySlug, login, makeStaff } from '../helpers';

type Session = Awaited<ReturnType<typeof login>>;

describe('multi-venue / date / time slots and season passes (e2e)', () => {
  let ctx: Ctx;
  let eventId: string;
  let staff: Session;
  beforeAll(async () => {
    ctx = await bootApp();
    eventId = (await eventBySlug(ctx, 'comedy-weekend')).id;
    staff = await login(ctx);
    await makeStaff(ctx, staff.phone);
  });
  afterAll(async () => ctx.app.close());

  const buy = async (s: Session, tierId: string, qty = 1) => {
    const q = (await ctx.http.post('/api/payment/book-ticket').set(auth(s.token)).send({ eventId, items: [{ tierId, qty }] }).expect(200)).body.data;
    return (await ctx.http.post('/api/payment/process-order').set(auth(s.token)).send({ ...q, gatewayPayload: { mockResult: 'success' } }).expect(200)).body.data.tickets[0];
  };
  const scan = (qrToken: string, scannedAt?: string) => scannedAt
    ? ctx.http.post('/api/gate/sync').set(auth(staff.token)).send({ eventId, deviceId: 'dev-x', scans: [{ localId: `l-${Math.random().toString(36).slice(2)}`, qrToken, entries: 1, scannedAt }] })
    : ctx.http.post('/api/gate/scan').set(auth(staff.token)).send({ qrToken, eventId });

  it('booking steps: venues → dates → time slots, plus season passes', async () => {
    const tree = (await ctx.http.get(`/api/booking/sessions?eventId=${eventId}`).expect(200)).body.data;
    expect(tree.venues.map((v: { name: string }) => v.name)).toEqual(['Indiranagar Social', 'Koramangala Hall']);
    expect(tree.venues[0].dates).toHaveLength(1);
    expect(tree.venues[0].dates[0].slots.map((x: { label: string }) => x.label)).toEqual(['Evening show', 'Late show']);
    expect(tree.seasonPasses[0]).toMatchObject({ name: 'Weekend pass', pricePaise: 149900 });
    const d = (await ctx.http.get('/api/event?slug=comedy-weekend').expect(200)).body.data;
    expect(d.isMultiSession).toBe(true);
    expect(d.sessions).toHaveLength(3);
    expect(d.tiers.filter((t: { sessionId: string | null }) => t.sessionId)).toHaveLength(3);
  });

  it('a show ticket carries its venue and date, and only scans on that day', async () => {
    const s = await login(ctx);
    const d = (await ctx.http.get('/api/event?slug=comedy-weekend')).body.data;
    const koramangala = d.sessions.find((x: { venueName: string }) => x.venueName === 'Koramangala Hall');
    const tier = d.tiers.find((t: { sessionId: string }) => t.sessionId === koramangala.id);
    const t = await buy(s, tier.id);
    const mine = (await ctx.http.get('/api/ticket/my-tickets').set(auth(s.token))).body.data.items.find((x: { id: string }) => x.id === t.id);
    expect(mine.venueName).toBe('Koramangala Hall');
    expect(mine.startDate).toBe(koramangala.startsAt);
    const today = (await scan(t.qrToken).expect(200)).body.data;
    expect(today.result).toBe('wrong_event');
    expect(today.message).toMatch(/This ticket is for \d{4}-\d{2}-\d{2} at Koramangala Hall/);
    const onDay = (await scan(t.qrToken, new Date(Date.parse(koramangala.startsAt) - 3600_000).toISOString()).expect(200)).body.data.results[0];
    expect(onDay.result).toBe('admitted');
  });

  it('season pass: one ticket and QR per day, each good only on its day for the pass’s people', async () => {
    const s = await login(ctx);
    const tree = (await ctx.http.get(`/api/booking/sessions?eventId=${eventId}`)).body.data;
    const pass = tree.seasonPasses[0];
    const first = await buy(s, pass.tierId, 2);
    const rows = await ctx.ds.getRepository(Ticket).find({ where: { bookingId: (await ctx.ds.getRepository(Ticket).findOneByOrFail({ id: first.id })).bookingId }, order: { validFrom: 'ASC' } });
    expect(rows).toHaveLength(2); // a two-day pass
    expect(rows.map((r) => [r.validFrom, r.validTo, r.seatLabel])).toEqual([
      [pass.validFrom, pass.validFrom, 'Day 1 of 2'], [pass.validTo, pass.validTo, 'Day 2 of 2'],
    ]);
    for (const r of rows) expect(r).toMatchObject({ passType: 'season', quantity: 2, entriesTotal: 2 });
    expect(rows[0].qrToken).not.toBe(rows[1].qrToken);
    expect(first.id).toBe(rows[0].id); // the purchase answers in day order
    const [d1, d2] = rows;
    const day1 = `${pass.validFrom}T14:00:00Z`;
    const day2 = `${pass.validTo}T14:00:00Z`;
    const r1 = (await scan(d1.qrToken, day1)).body.data.results[0];
    const r2 = (await scan(d1.qrToken, day1)).body.data.results[0];
    const r3 = (await scan(d1.qrToken, day1)).body.data.results[0];
    expect([r1.result, r2.result, r3.result]).toEqual(['admitted', 'admitted', 'already_used']);
    // Day 1's QR is no use on day 2; day 2 has its own.
    expect((await scan(d1.qrToken, day2)).body.data.results[0].result).toBe('not_active');
    expect((await scan(d2.qrToken, day1)).body.data.results[0].result).toBe('not_active');
    expect((await scan(d2.qrToken, day2)).body.data.results[0].result).toBe('admitted');
    expect((await scan(d2.qrToken, '2000-01-01T10:00:00Z')).body.data.results[0].result).toBe('not_active');
    expect(await ctx.ds.getRepository(CheckIn).countBy({ ticketId: d1.id, result: 'admitted' })).toBe(2);

    // A used day can't be passed on; an unused day can, by itself.
    const mine = (await ctx.http.get('/api/ticket/my-tickets').set(auth(s.token))).body.data.items as { id: string; transferableUnits: number; seatLabel: string }[];
    expect(mine.find((x) => x.id === d1.id)!.transferableUnits).toBe(0);
    expect(mine.find((x) => x.id === d2.id)!.transferableUnits).toBe(1); // one of its two people already went in
    const friend = await login(ctx);
    await ctx.http.post('/api/ticket/split').set(auth(s.token)).send({ ticketId: d1.id, quantity: 1, phone: friend.phone }).expect(400);
    const tr = (await ctx.http.post('/api/ticket/split').set(auth(s.token)).send({ ticketId: d2.id, quantity: 1, phone: friend.phone }).expect(200)).body.data;
    await ctx.http.post(`/api/ticket/transfers/${tr.id}/claim`).set(auth(friend.token)).expect(200);
    const got = (await ctx.http.get('/api/ticket/my-tickets').set(auth(friend.token))).body.data.items[0];
    expect(got).toMatchObject({ quantity: 1, entryTotal: 1, passType: 'season', validFrom: pass.validTo, validTo: pass.validTo, seatLabel: 'Day 2 of 2' });
  });

  it('a pass shown at several gates at the same moment still admits only its people for the day', async () => {
    const s = await login(ctx);
    const pass = (await ctx.http.get(`/api/booking/sessions?eventId=${eventId}`)).body.data.seasonPasses[0];
    const t = await buy(s, pass.tierId, 2);
    const day = `${pass.validFrom}T15:00:00Z`;
    const results = (await Promise.all(Array.from({ length: 6 }, () => scan(t.qrToken, day)))).map((r) => r.body.data.results[0].result as string);
    expect(results.filter((r) => r === 'admitted')).toHaveLength(2);
    expect(results.filter((r) => r === 'already_used')).toHaveLength(4);
    expect((await ctx.ds.getRepository(Ticket).findOneByOrFail({ id: t.id })).entriesUsed).toBe(2);
  });

  it('the same offline scan uploaded twice at once is applied once', async () => {
    const s = await login(ctx);
    const pass = (await ctx.http.get(`/api/booking/sessions?eventId=${eventId}`)).body.data.seasonPasses[0];
    const t = await buy(s, pass.tierId, 2);
    const body = { eventId, deviceId: 'dev-twice', scans: [{ localId: 'same-scan-1', qrToken: t.qrToken, entries: 1, scannedAt: `${pass.validFrom}T16:00:00Z` }] };
    const send = () => ctx.http.post('/api/gate/sync').set(auth(staff.token)).send(body);
    const out = (await Promise.all([send(), send(), send()])).map((r) => r.body.data.results[0]);
    expect(out.every((r: { result: string }) => r.result === 'admitted')).toBe(true);
    expect(out.filter((r: { duplicate?: boolean }) => r.duplicate)).toHaveLength(2);
    expect(out.some((r: { conflict?: boolean }) => r.conflict)).toBe(false);
    expect((await ctx.ds.getRepository(Ticket).findOneByOrFail({ id: t.id })).entriesUsed).toBe(1);
    expect(await ctx.ds.getRepository(CheckIn).countBy({ ticketId: t.id })).toBe(1);
  });

  it('a ticket that was passed on stays in the offline list, so its old QR is refused with no network', async () => {
    const s = await login(ctx);
    const d = (await ctx.http.get('/api/event?slug=comedy-weekend')).body.data;
    const tier = d.tiers.find((x: { sessionId: string | null }) => x.sessionId);
    const t = await buy(s, tier.id);
    const friend = await login(ctx);
    const tr = (await ctx.http.post('/api/ticket/split').set(auth(s.token)).send({ ticketId: t.id, quantity: 1, phone: friend.phone }).expect(200)).body.data;
    await ctx.http.post(`/api/ticket/transfers/${tr.id}/claim`).set(auth(friend.token)).expect(200);
    const m = (await ctx.http.get(`/api/gate/events/${eventId}/manifest`).set(auth(staff.token)).expect(200)).body.data;
    const row = m.tickets.find((x: { id: string }) => x.id === t.id);
    expect(row).toBeDefined();
    const { tokenHash } = await import('../../src/gate/gate.controller');
    // Either its status says so, or the hash no longer matches the QR the sender still has.
    expect(row.status !== 'active' || row.h !== tokenHash(t.qrToken)).toBe(true);
  });

  it('manifest carries the show date and season rules for offline scanning', async () => {
    const m = (await ctx.http.get(`/api/gate/events/${eventId}/manifest`).set(auth(staff.token)).expect(200)).body.data;
    expect(m.tickets.some((t: { date: string | null }) => /^\d{4}-\d{2}-\d{2}$/.test(t.date ?? ''))).toBe(true);
    expect(m.tickets.find((t: { season: unknown }) => t.season).season).toMatchObject({ perDay: 2, from: expect.any(String), to: expect.any(String) });
  });

  it('sharing part of a season pass moves whole-pass entries', async () => {
    const s = await login(ctx);
    const pass = (await ctx.http.get(`/api/booking/sessions?eventId=${eventId}`)).body.data.seasonPasses[0];
    const t = await buy(s, pass.tierId, 2);
    const friend = await login(ctx);
    const tr = (await ctx.http.post('/api/ticket/split').set(auth(s.token)).send({ ticketId: t.id, quantity: 1, phone: friend.phone }).expect(200)).body.data;
    await ctx.http.post(`/api/ticket/transfers/${tr.id}/claim`).set(auth(friend.token)).expect(200);
    const got = (await ctx.http.get('/api/ticket/my-tickets').set(auth(friend.token))).body.data.items[0];
    expect(got).toMatchObject({ quantity: 1, entryTotal: 1, seatLabel: 'Day 1 of 2' }); // that day, for one person
  });

  it('ended shows cannot be booked', async () => {
    const s = await login(ctx);
    const sess = (await ctx.ds.getRepository(EventSession).findBy({ eventId }))[0];
    const d = (await ctx.http.get('/api/event?slug=comedy-weekend')).body.data;
    const tier = d.tiers.find((t: { sessionId: string }) => t.sessionId === sess.id);
    await ctx.ds.getRepository(EventSession).update({ id: sess.id }, { startsAt: new Date(Date.now() - 10 * 3600_000), endsAt: new Date(Date.now() - 8 * 3600_000) });
    const r = await ctx.http.post('/api/payment/book-ticket').set(auth(s.token)).send({ eventId, items: [{ tierId: tier.id, qty: 1 }] }).expect(400);
    expect(r.body.error.message).toMatch(/no longer available/);
  });
});
