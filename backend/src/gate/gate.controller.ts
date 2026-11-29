import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsDateString, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min, ValidateNested,
} from 'class-validator';
import { createHash } from 'crypto';
import { DataSource, EntityManager, In, MoreThanOrEqual } from 'typeorm';
import { ApiError } from '../common/api-error';
import { AuthedRequest, JwtAuthGuard } from '../common/jwt-auth.guard';
import { RateLimit, SkipGlobalRateLimit } from '../infra/rate-limit.guard';
import { verifyTicketQr } from '../common/signing';
import { eventAs, myEventRoles } from '../common/event-access';
import { config } from '../config/config';
import { istDate, istDayRange } from '../common/ist';
import { CheckIn, EventEntity, EventSession, Ticket } from '../db/entities';

class ScanDto {
  @IsString() @Length(10, 300) qrToken!: string;
  @IsUUID() eventId!: string;
  /** How many people from a group ticket enter now (default 1). */
  @IsOptional() @IsInt() @Min(1) @Max(50) entries?: number;
}

class OfflineScanDto {
  /** The scanner's own id for this scan — makes re-sync idempotent. */
  @IsString() @Matches(/^[\w-]{4,64}$/) localId!: string;
  @IsString() @Length(10, 300) qrToken!: string;
  @IsInt() @Min(1) @Max(50) entries!: number;
  @IsDateString() scannedAt!: string;
}

class SyncDto {
  @IsUUID() eventId!: string;
  @IsString() @Matches(/^[\w-]{4,64}$/) deviceId!: string;
  @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => OfflineScanDto) scans!: OfflineScanDto[];
}

export type ScanResult = 'admitted' | 'already_used' | 'wrong_event' | 'invalid' | 'not_active';

export const tokenHash = (qr: string) => createHash('sha256').update(qr.trim()).digest('hex');

/** Show id to its IST day and venue (looked up once per upload, not once per scan). */
type ShowDays = Map<string, { day: string; venueName: string } | null>;

/** People a season pass admits each day: its tickets x entries per ticket. */
export const seasonEntriesPerDay = (t: Pick<Ticket, 'quantity' | 'entryPerTicket'>) => t.quantity * Math.max(1, t.entryPerTicket ?? 1);

/**
 * Event check-in, used by the /gate PWA and the GatePass Organiser app.
 * Staff and admins can scan at any live event; organisers, event admins and
 * scanners only at events they have that job on (sellers can't scan).
 * Online: POST scan. Offline: download the manifest before doors open, scan
 * against it on the device, then POST sync when the network returns.
 */
@UseGuards(JwtAuthGuard)
@Controller('gate')
export class GateController {
  constructor(private readonly ds: DataSource) {}

  @Get('events')
  async upcoming(@Req() req: AuthedRequest) {
    const since = new Date(Date.now() - 24 * 3600_000);
    let own = {};
    if (!this.anyGate(req)) {
      const mine = [...(await myEventRoles(this.ds.manager, req.userId!)).entries()].filter(([, r]) => r !== 'seller').map(([id]) => id);
      if (!mine.length) return { items: [] };
      own = { id: In(mine) };
    }
    const list = await this.ds.getRepository(EventEntity).find({
      where: { status: 'live', startDate: MoreThanOrEqual(since), ...own },
      order: { startDate: 'ASC' },
      take: 50,
    });
    return { items: list.map((e) => ({ id: e.id, title: e.title, venueName: e.venueName, startDate: e.startDate })) };
  }

  @Get('events/:id/stats')
  async stats(@Req() req: AuthedRequest, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.access(req, id);
    const r = await this.ds.getRepository(Ticket).createQueryBuilder('t')
      .select('COALESCE(SUM(t."entriesTotal"),0)', 'total')
      .addSelect('COALESCE(SUM(t."entriesUsed"),0)', 'used')
      .where('t."eventId" = :id AND t.status NOT IN (:...s)', { id, s: ['cancelled', 'transferred'] })
      .getRawOne<{ total: string; used: string }>();
    return { entriesTotal: Number(r?.total ?? 0), entriesUsed: Number(r?.used ?? 0) };
  }

  /**
   * Everything a scanner needs to validate tickets with no network:
   * the Ed25519 public key and, per ticket, a SHA-256 of its current QR token
   * (never the token itself, so a lost device can't be used to print tickets).
   */
  @Get('events/:id/manifest')
  async manifest(@Req() req: AuthedRequest, @Param('id', new ParseUUIDPipe()) id: string) {
    const event = await this.access(req, id);
    // Tickets that were passed on stay in the list (with the hash of a QR nobody
    // holds): a scanner with no network then refuses their old QR, instead of
    // taking it for a ticket bought after the list was downloaded.
    const tickets = await this.ds.getRepository(Ticket).find({
      where: { eventId: id },
      select: ['id', 'qrToken', 'entriesUsed', 'entriesTotal', 'status', 'seatLabel', 'tierName', 'sessionId', 'passType', 'validFrom', 'validTo', 'quantity', 'entryPerTicket'],
    });
    const today = istDate(new Date());
    const [ts, te] = istDayRange(today);
    const usedToday = new Map((await this.ds.getRepository(CheckIn).createQueryBuilder('c')
      .select('c."ticketId"', 'id').addSelect('SUM(c.entries)', 'n')
      .where('c."eventId" = :id AND c.result = :r AND COALESCE(c."scannedAt", c."createdAt") >= :ts AND COALESCE(c."scannedAt", c."createdAt") < :te', { id, r: 'admitted', ts, te })
      .groupBy('c."ticketId"').getRawMany<{ id: string; n: string }>()).map((r) => [r.id, Number(r.n)]));
    const sessionDates = new Map((await this.ds.getRepository(EventSession).find({ where: { eventId: id }, select: ['id', 'startsAt'] })).map((x) => [x.id, istDate(x.startsAt)]));
    return {
      eventId: id,
      title: event.title,
      generatedAt: new Date().toISOString(),
      publicKey: config().ticketKey.publicKeyRaw,
      tickets: tickets.map((t) => ({
        id: t.id, h: tokenHash(t.qrToken), used: t.entriesUsed, total: t.entriesTotal, status: t.status,
        // A season pass's day ticket: "Weekend pass · Day 2 of 9".
        label: t.passType === 'season' && t.seatLabel ? `${t.tierName} · ${t.seatLabel}` : t.seatLabel ?? t.tierName,
        // Scan rules the device applies offline:
        date: t.sessionId ? sessionDates.get(t.sessionId) ?? null : null, // only valid on this IST day
        season: t.passType === 'season'
          ? { from: t.validFrom, to: t.validTo, perDay: seasonEntriesPerDay(t), usedToday: usedToday.get(t.id) ?? 0, day: today }
          : null,
      })),
    };
  }

  @Post('scan')
  @HttpCode(200)
  // Per scanner account (10 a second), not shared by every gate on the venue Wi-Fi.
  @SkipGlobalRateLimit()
  @RateLimit({ bucket: 'gate-scan', limit: 600, windowSec: 60 })
  async scan(@Req() req: AuthedRequest, @Body() dto: ScanDto) {
    await this.access(req, dto.eventId);
    return this.apply(this.ds.manager, req.userId!, dto.eventId, dto.qrToken, dto.entries ?? 1);
  }

  /**
   * Uploads scans made offline. Each is re-validated and applied atomically.
   * A scan the device admitted that the server can no longer honour (the
   * ticket was used at another gate meanwhile) comes back as a conflict for
   * the staff to review. Re-sending the same (deviceId, localId) is a no-op.
   */
  @Post('sync')
  @HttpCode(200)
  @SkipGlobalRateLimit()
  @RateLimit({ bucket: 'gate-sync', limit: 120, windowSec: 60 })
  async sync(@Req() req: AuthedRequest, @Body() dto: SyncDto) {
    await this.access(req, dto.eventId);
    const results: { localId: string; result: string; message?: string; duplicate?: boolean; conflict?: boolean }[] = [];
    const shows: ShowDays = new Map();
    for (const s of dto.scans) {
      // One transaction per scan, serialised on (device, scan id): a batch the
      // app re-sends while the first upload is still running waits here, then
      // finds the recorded scan instead of using the ticket's entries twice.
      const out = await this.ds.transaction(async (m) => {
        await m.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`gate:${dto.deviceId}:${s.localId}`]);
        const prev = await m.findOneBy(CheckIn, { deviceId: dto.deviceId, localId: s.localId });
        if (prev) return { localId: s.localId, result: prev.result, duplicate: true };
        const r = await this.apply(m, req.userId!, dto.eventId, s.qrToken, s.entries, {
          deviceId: dto.deviceId, localId: s.localId, scannedAt: new Date(s.scannedAt),
        }, shows);
        return { localId: s.localId, result: r.result, message: r.message, conflict: r.result !== 'admitted' };
      });
      results.push(out);
    }
    return { results, synced: results.length };
  }

  /** Staff and admins work every gate. */
  private anyGate(req: AuthedRequest) {
    return !!req.userRoles?.some((r) => r === 'staff' || r === 'admin');
  }

  /** Everyone else only the gates of events they organise or were given scanning on. */
  private async access(req: AuthedRequest, eventId: string) {
    if (!this.anyGate(req)) return (await eventAs(this.ds.manager, req, eventId, 'scan')).event;
    const ev = await this.ds.getRepository(EventEntity).findOneBy({ id: eventId });
    if (!ev) throw new ApiError('NOT_FOUND', 'Event not found');
    return ev;
  }

  private async apply(
    m: EntityManager,
    staffUserId: string,
    eventId: string,
    qrToken: string,
    n: number,
    offline?: { deviceId: string; localId: string; scannedAt: Date },
    shows: ShowDays = new Map(),
  ) {
    const token = qrToken.trim();
    const claims = verifyTicketQr(token);
    const respond = async (result: ScanResult, t?: Ticket | null, message?: string, em: EntityManager = m) => {
      await em.createQueryBuilder().insert().into(CheckIn).values({
        ticketId: t?.id ?? null, eventId, staffUserId, result, entries: result === 'admitted' ? n : 0,
        offline: !!offline, deviceId: offline?.deviceId ?? null, localId: offline?.localId ?? null,
        scannedAt: offline?.scannedAt ?? null,
      }).orIgnore().execute();
      return {
        result,
        message: message ?? result,
        ticket: t
          ? { id: t.id, eventTitle: t.eventTitle, tierName: t.tierName, seatLabel: t.seatLabel, entryUsed: t.entriesUsed, entryTotal: t.entriesTotal }
          : null,
      };
    };
    const stale = (t: Ticket) => (t.status === 'transferred' ? 'These tickets were passed on to someone else' : 'Old QR — ask for the latest one in the app');

    if (!claims) return respond('invalid', null, 'Not a valid ticket');
    if (claims.eventId !== eventId) {
      const ev = await m.findOne(EventEntity, { where: { id: claims.eventId }, select: ['id', 'title'] });
      return respond('wrong_event', null, `This ticket is for ${ev?.title ?? 'another event'}`);
    }
    const t = await m.findOneBy(Ticket, { id: claims.ticketId });
    if (!t) return respond('invalid', null, 'Ticket not recognised');
    if (t.qrToken !== token) return respond('invalid', t, stale(t));
    if (t.status !== 'active') return respond('not_active', t, `Ticket is ${t.status}`);

    const when = offline?.scannedAt ?? new Date();
    const day = istDate(when);
    if (t.sessionId) {
      if (!shows.has(t.sessionId)) {
        const sess = await m.findOne(EventSession, { where: { id: t.sessionId }, select: ['id', 'startsAt', 'venueName'] });
        shows.set(t.sessionId, sess ? { day: istDate(sess.startsAt), venueName: sess.venueName } : null);
      }
      const show = shows.get(t.sessionId);
      if (show && show.day !== day) return respond('wrong_event', t, `This ticket is for ${show.day} at ${show.venueName}`);
    }
    if (t.passType === 'season') {
      if ((t.validFrom && day < t.validFrom) || (t.validTo && day > t.validTo)) {
        return respond('not_active', t, `Pass valid ${t.validFrom} to ${t.validTo}`);
      }
      // Per-day limit, checked under a row lock. The check-in row is written in
      // the same transaction: two gates scanning the pass at the same moment
      // queue on the lock, and the second one sees the first one's entry.
      return m.transaction(async (tx) => {
        const locked = await tx.createQueryBuilder(Ticket, 't').setLock('pessimistic_write').where('t.id = :id', { id: t.id }).getOneOrFail();
        // Shared or cancelled while this scan waited for the lock.
        if (locked.qrToken !== token) return respond('invalid', locked, stale(locked), tx);
        if (locked.status !== 'active') return respond('not_active', locked, `Ticket is ${locked.status}`, tx);
        const [ds, de] = istDayRange(day);
        const today = await tx.createQueryBuilder(CheckIn, 'c').select('COALESCE(SUM(c.entries),0)', 'n')
          .where('c."ticketId" = :id AND c.result = :r AND COALESCE(c."scannedAt", c."createdAt") >= :ds AND COALESCE(c."scannedAt", c."createdAt") < :de',
            { id: t.id, r: 'admitted', ds, de })
          .getRawOne<{ n: string }>();
        const used = Number(today?.n ?? 0);
        const left = Math.max(0, seasonEntriesPerDay(locked) - used);
        if (n > left) return respond('already_used', locked, left > 0 ? `Only ${left} more today` : 'Already used today', tx);
        locked.entriesUsed += n;
        await tx.save(locked);
        return respond('admitted', locked, left - n > 0 ? `Admit ${n}. ${left - n} more today.` : `Admit ${n}`, tx);
      });
    }

    // Atomic: only succeeds if enough entries remain (no double admission).
    const upd = await m.createQueryBuilder().update(Ticket)
      .set({ entriesUsed: () => `"entriesUsed" + ${Number(n)}` })
      .where('id = :id AND status = :s AND "entriesUsed" + :n <= "entriesTotal" AND "qrToken" = :tok', { id: t.id, s: 'active', n, tok: token })
      .returning('*')
      .execute();
    const after = (upd.raw as Ticket[])[0];
    if (!after) {
      const left = t.entriesTotal - t.entriesUsed;
      return respond('already_used', t, left > 0 ? `Only ${left} entr${left === 1 ? 'y' : 'ies'} left` : 'Already checked in');
    }
    const left = after.entriesTotal - after.entriesUsed;
    return respond('admitted', after, left > 0 ? `Admit ${n}. ${left} more on this ticket.` : `Admit ${n}`);
  }
}
