import 'dart:async';

import 'gate_store.dart';
import 'qr.dart';

/// The offline list of an event and the count of what this phone has let in
/// against it. Shared by the scanner (which downloads the list when asked)
/// and the background download after the events load, so both keep the count
/// right and an open scanner always works from the newest list.
class GateLists {
  GateLists._();

  /// Entries this device admitted on a ticket (or, with [day], on a pass that day).
  static String usedKey(String eventId, String ticketId, [String? day]) => '$eventId:$ticketId${day == null ? '' : '|$day'}';

  /// "This phone already let this ticket in while it wasn't on the list."
  /// Kept outside the event's usage keys so a fresh list doesn't wipe it.
  static String newTicketKey(String eventId, String ticketId) => 'new|$eventId:$ticketId';

  /// The usage keys one admitted scan counts against.
  static Map<String, int> usage(String eventId, String ticketId, int entries, {DateTime? at}) =>
      {usedKey(eventId, ticketId): entries, usedKey(eventId, ticketId, istDay(at)): entries};

  static final _saved = StreamController<String>.broadcast(sync: true);

  /// Event ids whose list on the phone was just replaced.
  static Stream<String> get onSaved => _saved.stream;

  /// Admits the server answered for, a few minutes back: a list requested
  /// before the answer arrived may not count them yet.
  static final _online = <({String eventId, String ticketId, int entries, DateTime at})>[];

  /// Records an admit the server made (online scan) so the phone counts it
  /// if the connection drops before the next list download.
  static Future<void> noteOnlineAdmit(GateStore store, String eventId, String qrToken, int entries, {DateTime? now}) async {
    final qr = TicketQr.parse(qrToken);
    if (qr == null || qr.eventId != eventId) return;
    final at = now ?? DateTime.now();
    _online
      ..removeWhere((o) => at.difference(o.at) > const Duration(minutes: 15))
      ..add((eventId: eventId, ticketId: qr.ticketId, entries: entries, at: at));
    await store.admit(usage(eventId, qr.ticketId, entries, at: at));
  }

  /// Saves a freshly downloaded list and brings the phone's count in line
  /// with it: the server has counted everything except the scans still
  /// waiting to upload and any online admit answered after [requestedAt]
  /// (when the download was asked for).
  static Future<void> install(GateStore store, String eventId, Map<String, dynamic> manifest, {required DateTime requestedAt}) async {
    await store.saveManifest(eventId, manifest);
    await rebuildUsage(store, eventId, since: requestedAt);
    _saved.add(eventId);
  }

  /// After a fresh list: what this phone admitted that the server hasn't
  /// counted yet is the scans still waiting to upload (plus online admits
  /// answered after [since]).
  static Future<void> rebuildUsage(GateStore store, String eventId, {DateTime? since}) async {
    final totals = <String, int>{};
    void add(String ticketId, int n, DateTime? at) {
      usage(eventId, ticketId, n, at: at).forEach((k, v) => totals[k] = (totals[k] ?? 0) + v);
    }

    for (final q in await store.queue()) {
      if (q['eventId'] != eventId) continue;
      final qr = TicketQr.parse('${q['qrToken']}');
      if (qr == null) continue;
      add(qr.ticketId, (q['entries'] as num? ?? 1).toInt(), DateTime.tryParse('${q['scannedAt']}'));
    }
    if (since != null) {
      for (final o in _online) {
        if (o.eventId == eventId && !o.at.isBefore(since)) add(o.ticketId, o.entries, o.at);
      }
    }
    await store.replaceLocalUsed(eventId, totals);
  }

  /// Tests only.
  static void reset() => _online.clear();
}
