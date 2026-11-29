import 'dart:async';
import 'dart:math';

import 'package:get/get.dart';

import 'package:gatepass_staff/core/api_client.dart';
import 'package:gatepass_staff/core/config.dart';
import 'package:gatepass_staff/data/models.dart';
import 'package:gatepass_staff/data/vendor_api.dart';
import 'package:gatepass_staff/gate/gate_lists.dart';
import 'package:gatepass_staff/gate/gate_store.dart';
import 'offline_validator.dart';
import 'package:gatepass_staff/gate/qr.dart';

/// Check-in for one event. A scan goes to the server first; with no answer in
/// a few seconds it is checked on the phone against the offline list,
/// admitted, queued, and uploaded when the connection returns. Once the
/// server has failed to answer, scans are checked on the phone straight away
/// (nobody waits out a timeout per guest) while the server is tried again in
/// the background.
class GateController extends GetxController {
  GateController({required this.api, required this.store, required this.eventId, required this.me, this.autoSync = true, bool? vouchers, DateTime Function()? clock})
      : validator = OfflineValidator(store),
        vouchers = vouchers ?? VendorConfig.vouchers,
        _now = clock ?? DateTime.now;

  final VendorApi api;
  final GateStore store;
  final OfflineValidator validator;
  final String eventId;
  final Me me;
  final bool autoSync;
  /// Partner vouchers on (off by default): otherwise a voucher code is just not a ticket.
  final bool vouchers;
  final DateTime Function() _now;

  /// The same QR must be out of the camera's view this long before it is read again.
  static const sameCodeGap = Duration(seconds: 2);
  /// While the server isn't answering, try it again in the background this often.
  static const probeEvery = Duration(seconds: 10);
  /// The "checked in" total (only shown in Gate Info) is refreshed at most this often.
  static const statsEvery = Duration(seconds: 30);
  /// After uploads, the offline list is re-downloaded at most this often.
  static const relistEvery = Duration(minutes: 2);
  /// A scan the server refused to take is offered again after this long (doubling, up to an hour).
  static const retryRefusedAfter = Duration(minutes: 5);

  final manifest = Rxn<Manifest>();
  final stats = Rxn<GateStats>();
  final result = Rxn<ScanOutcome>();
  /// Goes up with every new result, so two identical results in a row still
  /// show as two (the card animates in again).
  final resultSeq = 0.obs;
  /// A code was accepted and is being checked.
  final checking = false.obs;
  final entries = 1.obs;
  final pending = 0.obs;
  final conflicts = <Map<String, dynamic>>[].obs;
  final downloading = false.obs;
  final syncing = false.obs;
  final listError = RxnString();
  /// Why some scans are not uploading (the server refused them). They stay
  /// on the phone and are offered again later; null when nothing is held back.
  final syncError = RxnString();
  /// Did the server answer last time (null: not tried yet this session)?
  /// While false, scans are checked on the phone without waiting for it.
  final online = RxnBool();

  static final _epoch = DateTime.fromMillisecondsSinceEpoch(0);

  bool _busy = false;
  bool _closed = false;
  String _seenCode = '';
  DateTime _seenAt = _epoch;
  Timer? _timer;
  StreamSubscription<String>? _listSub;
  int _seq = 0;
  String? _deviceId;
  bool _installing = false;
  bool _probing = false;
  bool _statsBusy = false;
  DateTime _probedAt = _epoch;
  DateTime _statsAt = _epoch;
  DateTime _listAt = _epoch;
  /// Scans the server refused: localId → (when to offer it again, times refused).
  final _held = <String, ({DateTime until, int times})>{};

  @override
  void onInit() {
    super.onInit();
    if (autoSync) _timer = Timer.periodic(VendorConfig.syncEvery, (_) => online.value == false ? probe() : sync());
    // A list downloaded elsewhere (in the background after the events load):
    // scan against it at once.
    _listSub = GateLists.onSaved.listen((id) {
      if (id == eventId && !_installing) unawaited(_reloadList());
    });
    init();
  }

  @override
  void onClose() {
    _closed = true;
    _timer?.cancel();
    _listSub?.cancel();
    super.onClose();
  }

  Future<void> init() async {
    await _reloadList();
    await _refreshLocal();
    await sync();
    if (_now().difference(_listAt) >= relistEvery) await download(quiet: true);
    await refreshStats(force: true);
  }

  Future<void> _reloadList() async {
    final saved = await store.manifest(eventId);
    if (saved == null) return;
    try {
      manifest.value = Manifest(saved);
    } catch (_) {
      // A damaged copy: keep whatever is loaded; the next download replaces it.
    }
  }

  Future<void> _refreshLocal() async {
    pending.value = await store.queueLength();
    conflicts.assignAll(await store.conflicts());
  }

  /// The "checked in" total. Throttled unless [force] (Gate Info opening).
  Future<void> refreshStats({bool force = false}) async {
    if (_statsBusy || (!force && _now().difference(_statsAt) < statsEvery)) return;
    _statsBusy = true;
    _statsAt = _now();
    try {
      final r = await api.gateStats(eventId);
      if (_closed) return;
      // Any real answer (even "no") means the server is there.
      online.value = !r.isUnavailable;
      if (r.isOk) stats.value = r.data;
    } finally {
      _statsBusy = false;
    }
  }

  /// Downloads the offline list. Do this before doors open, on good Wi-Fi.
  Future<bool> download({bool quiet = false}) async {
    if (downloading.value) return false;
    downloading.value = true;
    if (!quiet) listError.value = null;
    final asked = _now();
    try {
      final r = await api.manifest(eventId);
      if (!r.isOk) {
        if (!quiet) listError.value = r.error;
        if (r.isNetworkError) online.value = false;
        return false;
      }
      final Manifest fresh;
      try {
        fresh = Manifest(r.data!);
      } catch (_) {
        if (!quiet) listError.value = ApiResult.badResponseMessage;
        return false;
      }
      online.value = true;
      _installing = true;
      try {
        await GateLists.install(store, eventId, r.data!, requestedAt: asked);
      } finally {
        _installing = false;
      }
      manifest.value = fresh;
      _listAt = _now();
      return true;
    } finally {
      downloading.value = false;
    }
  }

  /// Handles one code from the camera or typed in. Returns null when ignored:
  /// another check is running, or it is the QR just read and still in front
  /// of the camera. The camera reports the same code several times a second,
  /// so each sighting pushes the "seen" time forward and the code is taken
  /// again only after it has been out of view for [sameCodeGap]; that time is
  /// counted from when the result came back, not from when the scan began.
  /// Typed codes are always checked.
  Future<ScanOutcome?> check(String raw, {bool fromCamera = true}) async {
    final code = raw.trim();
    if (code.isEmpty) return null;
    if (fromCamera && code == _seenCode) {
      final now = _now();
      final away = now.difference(_seenAt);
      _seenAt = now;
      if (_busy || away < sameCodeGap) return null;
    }
    if (_busy) return null;
    _busy = true;
    if (fromCamera) {
      _seenCode = code;
      _seenAt = _now();
    }
    checking.value = true;
    final n = entries.value;
    try {
      final out = vouchers && isVoucherCode(code) ? await _voucher(code, n) : await _ticket(code, n);
      result.value = out;
      resultSeq.value++;
      entries.value = 1;
      return out;
    } finally {
      if (fromCamera && _seenCode == code) _seenAt = _now();
      checking.value = false;
      _busy = false;
    }
  }

  /// Back to "ready" (the screen clears an old verdict after a few seconds).
  void clearResult() {
    if (!_busy) result.value = null;
  }

  Future<ScanOutcome> _voucher(String code, int n) async {
    if (!me.canRedeemVouchers) return const ScanOutcome(ScanResult.invalid, 'Partner vouchers are redeemed by gate staff', voucher: true);
    final r = await api.redeemVoucher(code, n);
    if (r.isOk) {
      final v = r.data!;
      return ScanOutcome(ScanResult.admitted, '${v.label} × ${v.units}', detail: '${v.brandName} · ${v.remaining} left', voucher: true);
    }
    return ScanOutcome(ScanResult.invalid, r.isUnavailable ? 'Vouchers need a connection to redeem. Try again in a moment.' : r.error!, voucher: true);
  }

  Future<ScanOutcome> _ticket(String code, int n) async {
    if (online.value != false) {
      final r = await api.scan(eventId, code, n);
      if (r.isOk) {
        online.value = true;
        final out = r.data!;
        if (out.admitted) {
          // Remember it here too: if the connection drops, this phone must
          // not let the same ticket in again from the offline list.
          await GateLists.noteOnlineAdmit(store, eventId, code, n, now: _now());
          final s = stats.value;
          if (s != null) stats.value = GateStats(s.entriesUsed + n, s.entriesTotal);
          unawaited(refreshStats());
        }
        return out;
      }
      if (!r.isUnavailable) return ScanOutcome(ScanResult.invalid, r.error!);
      // No answer: from here on check on the phone first.
      online.value = false;
      _probedAt = _now();
    } else if (_now().difference(_probedAt) >= probeEvery) {
      unawaited(probe());
    }
    final scan = <String, dynamic>{
      'localId': '${await _device()}-${_now().millisecondsSinceEpoch}-${_seq++}${Random().nextInt(1 << 20).toRadixString(36)}',
      'eventId': eventId,
      'qrToken': code,
      'entries': n,
      'scannedAt': _now().toUtc().toIso8601String(),
    };
    final out = await validator.check(eventId, manifest.value, code, n, now: _now(), scan: scan);
    if (out.admitted) pending.value = await store.queueLength();
    return out;
  }

  Future<String> _device() async => _deviceId ??= await store.deviceId();

  /// Is the server back? Asked in the background while scans are being
  /// checked on the phone; a yes sends the next scan online again and
  /// uploads what is waiting.
  Future<void> probe() async {
    if (_probing || _closed) return;
    _probing = true;
    _probedAt = _now();
    try {
      await refreshStats(force: true);
      if (!_closed && online.value == true && pending.value > 0) await sync();
    } finally {
      _probing = false;
    }
  }

  bool _isHeld(Map<String, dynamic> scan) {
    final h = _held['${scan['localId']}'];
    return h != null && _now().isBefore(h.until);
  }

  void _hold(Iterable<Map<String, dynamic>> scans) {
    for (final s in scans) {
      final id = '${s['localId']}';
      final times = (_held[id]?.times ?? 0) + 1;
      final wait = retryRefusedAfter * (1 << min(times - 1, 4));
      _held[id] = (until: _now().add(wait > const Duration(hours: 1) ? const Duration(hours: 1) : wait), times: times);
    }
  }

  /// Uploads scans made offline. Safe to repeat: the server ignores a scan it
  /// already has. A scan leaves the phone only when the server has answered
  /// for it by name: accepted, or refused as a conflict to review. If the
  /// server refuses a whole upload (access removed, a request it can't read)
  /// every scan in it stays queued, the reason is shown, and it is offered
  /// again later rather than every few seconds. [force] (Upload Now) offers
  /// held scans again at once.
  Future<void> sync({bool force = false}) async {
    if (syncing.value) return;
    syncing.value = true;
    try {
      final queue = await store.queue();
      _held.removeWhere((id, _) => !queue.any((q) => q['localId'] == id));
      if (queue.isEmpty) return;
      final deviceId = await _device();
      final byEvent = <String, List<Map<String, dynamic>>>{};
      for (final q in queue) {
        if (force || !_isHeld(q)) byEvent.putIfAbsent('${q['eventId']}', () => []).add(q);
      }
      var uploaded = false;
      events:
      for (final e in byEvent.entries) {
        for (var i = 0; i < e.value.length; i += 200) {
          final sent = await _upload(e.key, deviceId, e.value.sublist(i, min(i + 200, e.value.length)));
          if (sent == null) break events; // offline, busy or erroring: try again later
          uploaded = uploaded || sent;
        }
      }
      if (uploaded) {
        if (_now().difference(_listAt) >= relistEvery) await download(quiet: true);
        await refreshStats();
      }
    } finally {
      await _refreshLocal();
      final held = _held.length;
      syncError.value = held == 0
          ? null
          : '${held == 1 ? '1 scan was' : '$held scans were'} not accepted (${_refusal ?? 'the server refused the upload'}). '
              '${held == 1 ? 'It is' : 'They are'} kept on this phone and will be tried again.';
      syncing.value = false;
    }
  }

  /// What the server said when it last refused an upload.
  String? _refusal;

  /// One upload. True: the server took it (answered scans leave the queue).
  /// False: the server refused it; the scans stay queued and are held back.
  /// Null: no answer at all; stop and try again later.
  Future<bool?> _upload(String event, String deviceId, List<Map<String, dynamic>> batch) async {
    final r = await api.sync(event, deviceId, [
      for (final b in batch) {'localId': b['localId'], 'qrToken': b['qrToken'], 'entries': b['entries'], 'scannedAt': b['scannedAt']},
    ]);
    if (r.isOk) {
      online.value = true;
      final answered = <String>{};
      for (final res in r.data!) {
        final b = batch.firstWhereOrNull((x) => x['localId'] == res.localId);
        if (b == null) continue;
        answered.add(res.localId);
        if (res.conflict) await store.addConflict(_conflict(b, res.message ?? res.result));
      }
      await store.dequeue(answered);
      answered.forEach(_held.remove);
      // Anything the server left out of its answer is still ours to send.
      final skipped = [for (final b in batch) if (!answered.contains(b['localId'])) b];
      if (skipped.isNotEmpty) {
        _hold(skipped);
        _refusal = 'the server did not answer for every scan';
      }
      return answered.isNotEmpty;
    }
    if (r.isUnavailable) {
      if (r.isNetworkError) online.value = false;
      return null;
    }
    online.value = true;
    // The request itself was turned down. If it's the content (one scan the
    // server can't read), send the halves so the good scans still get through.
    if (batch.length > 1 && const [400, 413, 422].contains(r.statusCode)) {
      final mid = batch.length ~/ 2;
      final a = await _upload(event, deviceId, batch.sublist(0, mid));
      if (a == null) return null;
      final b = await _upload(event, deviceId, batch.sublist(mid));
      if (b == null) return null;
      return a || b;
    }
    _hold(batch);
    _refusal = r.error ?? 'the server refused the upload';
    return false;
  }

  Map<String, dynamic> _conflict(Map<String, dynamic> scan, String message) {
    final qr = TicketQr.parse('${scan['qrToken']}');
    return {
      'eventId': scan['eventId'],
      'at': scan['scannedAt'],
      'message': message,
      'ticket': qr == null ? '' : qr.ticketId.substring(qr.ticketId.length - 6),
      // The whole record, so a supervisor (or support) can find the ticket.
      'ticketId': qr?.ticketId,
      'localId': scan['localId'],
      'entries': scan['entries'],
    };
  }

  Future<void> clearConflicts() async {
    await store.clearConflicts();
    conflicts.clear();
  }
}
