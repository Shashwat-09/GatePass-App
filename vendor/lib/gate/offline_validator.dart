import 'package:gatepass_staff/data/models.dart';
import 'package:gatepass_staff/gate/gate_lists.dart';
import 'package:gatepass_staff/gate/gate_store.dart';
import 'package:gatepass_staff/gate/qr.dart';

/// Offline list as downloaded from `gate/events/:id/manifest`.
class Manifest {
  Manifest(this.raw)
      : eventId = '${raw['eventId']}',
        publicKey = '${raw['publicKey']}',
        generatedAt = DateTime.tryParse('${raw['generatedAt']}') ?? DateTime.fromMillisecondsSinceEpoch(0),
        byId = {for (final t in (raw['tickets'] as List? ?? const [])) '${(t as Map)['id']}': Map<String, dynamic>.from(t)};
  final Map<String, dynamic> raw;
  final String eventId;
  final String publicKey;
  final DateTime generatedAt;
  final Map<String, Map<String, dynamic>> byId;
  int get ticketCount => byId.length;
}

/// The same checks the server makes, against the offline list, for when the
/// gate has no connection (a port of the /gate PWA's rules):
/// known ticket → hash, status, show day, season-pass day limit, entries left;
/// ticket not on the list (bought after it was downloaded) → Ed25519
/// signature, one person, once per phone.
class OfflineValidator {
  OfflineValidator(this.store);
  final GateStore store;

  static String usedKey(String eventId, String ticketId, [String? day]) => GateLists.usedKey(eventId, ticketId, day);

  /// Checks [code] and, when it admits, records it in the same single write:
  /// the entries used on this phone and, if [scan] is given, that record in
  /// the upload queue (its `entries` set to what was actually let in).
  Future<ScanOutcome> check(String eventId, Manifest? m, String code, int n, {DateTime? now, Map<String, dynamic>? scan}) async {
    final qr = TicketQr.parse(code);
    if (qr == null) return const ScanOutcome(ScanResult.invalid, 'Not a valid ticket', offline: true);
    if (m == null) return const ScanOutcome(ScanResult.invalid, 'No offline list on this phone. Connect and download it.', offline: true);
    if (qr.eventId != eventId) return const ScanOutcome(ScanResult.wrongEvent, 'This ticket is for another event', offline: true);
    final today = istDay(now);
    final t = m.byId[qr.ticketId];
    if (t != null) {
      final label = t['label']?.toString();
      if (qr.hash != t['h']) return ScanOutcome(ScanResult.invalid, 'Old or passed-on QR. Ask for the latest one in the app.', detail: label, offline: true);
      if (t['status'] != 'active') return ScanOutcome(ScanResult.notActive, 'Ticket is ${t['status']}', detail: label, offline: true);
      if (t['date'] != null && t['date'] != today) return ScanOutcome(ScanResult.wrongEvent, 'This ticket is for ${t['date']}', detail: label, offline: true);
      final season = t['season'];
      if (season is Map) {
        final from = season['from'] as String?;
        final to = season['to'] as String?;
        if ((from != null && today.compareTo(from) < 0) || (to != null && today.compareTo(to) > 0)) {
          return ScanOutcome(ScanResult.notActive, 'Pass valid $from to $to', detail: label, offline: true);
        }
        final key = usedKey(eventId, qr.ticketId, today);
        final local = await store.localUsed(key);
        final base = season['day'] == today ? (season['usedToday'] as num? ?? 0).toInt() : 0;
        final left = (season['perDay'] as num? ?? 1).toInt() - base - local;
        if (left < n) return ScanOutcome(ScanResult.alreadyUsed, left > 0 ? 'Only $left more today' : 'Already used today', detail: label, offline: true);
        await store.admit({key: n}, scan: scan);
        return ScanOutcome(ScanResult.admitted, left - n > 0 ? 'Admit $n. ${left - n} more today.' : 'Admit $n', detail: label, offline: true);
      }
      final key = usedKey(eventId, qr.ticketId);
      final local = await store.localUsed(key);
      final left = (t['total'] as num? ?? 1).toInt() - (t['used'] as num? ?? 0).toInt() - local;
      if (left < n) {
        return ScanOutcome(ScanResult.alreadyUsed, left > 0 ? 'Only $left ${left == 1 ? 'entry' : 'entries'} left' : 'Already checked in',
            detail: label, offline: true);
      }
      await store.admit({key: n}, scan: scan);
      return ScanOutcome(ScanResult.admitted, left - n > 0 ? 'Admit $n. ${left - n} more on this ticket.' : 'Admit $n', detail: label, offline: true);
    }
    // Not on the list (bought after it was downloaded): trust the server's
    // signature, but the phone can't know how many entries the ticket holds,
    // so it lets in ONE person, once. The marker outlives a list re-download.
    if (!await qr.verify(m.publicKey)) return const ScanOutcome(ScanResult.invalid, 'Forged or damaged QR', offline: true);
    final marker = GateLists.newTicketKey(eventId, qr.ticketId);
    final key = usedKey(eventId, qr.ticketId);
    if (await store.localUsed(marker) > 0 || await store.localUsed(key) > 0) {
      return const ScanOutcome(ScanResult.alreadyUsed, 'Already checked in on this phone. New ticket: more people on it need a connection.', offline: true);
    }
    scan?['entries'] = 1;
    await store.admit({marker: 1, key: 1}, scan: scan);
    return ScanOutcome(
      ScanResult.admitted,
      n > 1
          ? 'Admit 1. One person only: new ticket, not on this phone’s list (signature checked). The others need a connection.'
          : 'Admit 1 · new ticket (signature checked)',
      offline: true,
    );
  }

  /// After a fresh list: what this phone admitted that the server hasn't seen
  /// yet is exactly the scans still waiting to upload.
  Future<void> rebuildLocalUsage(String eventId) => GateLists.rebuildUsage(store, eventId);
}
