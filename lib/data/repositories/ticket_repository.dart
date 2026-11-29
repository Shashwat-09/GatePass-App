import 'dart:async';
import 'dart:convert';

import '../../core/constants.dart';
import '../../core/format.dart';
import '../../services/network/api_service.dart';
import '../../services/storage/local_storage.dart';
import '../mock_data.dart';
import '../models/models.dart';

/// Tickets, offline copies, sharing (split/claim/claim-back) and exports.
class TicketRepository {
  TicketRepository(this._api, this._storage);
  final ApiService _api;
  final LocalStorage _storage;

  /// Max tickets kept on the device for offline entry.
  static const offlineLimit = 200;

  /// A page of tickets. If the network or server is down, upcoming tickets
  /// come from the on-device copy so QR codes still open at the venue.
  /// (Screens show [cachedPage] first and call this behind it.)
  Future<ApiResult<Paged<TicketModel>>> myTickets({String scope = 'upcoming', int page = 1, String? source}) async {
    if (AppConfig.useMockData) {
      return ApiResult.ok(Paged(scope == 'upcoming' ? MockData.tickets : <TicketModel>[], total: MockData.tickets.length));
    }
    final r = (await _api.request(Endpoints.myTickets,
            query: {'scope': scope, 'page': '$page', 'limit': '${AppConfig.pageSize}', if (source != null) 'source': source}))
        .parse((d) => Paged.fromJson(d, TicketModel.fromJson));
    if (!r.isOk) {
      // A definite "not signed in" / "not allowed" never falls back to saved tickets.
      final cached = scope == 'upcoming' && r.statusCode != 401 && r.statusCode != 403 ? cachedPage(source: source) : null;
      if (cached == null) return r;
      return ApiResult.ok(page > 1 ? const Paged([], total: 0, fromCache: true) : cached);
    }
    final p = r.data!;
    if (scope == 'upcoming' && page == 1 && source == null) {
      if (p.total <= p.items.length) {
        await _saveCache(p.items);
      } else {
        await syncOffline(); // more than one page: fetch the rest for offline use
      }
    }
    return r;
  }

  /// The upcoming tickets saved on this phone, as a page: shown at once while
  /// the network answers (or doesn't). null when nothing has been saved yet.
  /// [source]: 'booked' | 'received' | null (both).
  Paged<TicketModel>? cachedPage({String? source}) {
    final all = cachedTickets();
    if (all == null) return null;
    final items = source == null ? all : all.where((t) => (source == 'received') == (t.receivedFrom != null)).toList();
    return Paged(items, total: items.length, fromCache: true);
  }

  Future<bool>? _syncing;

  /// Bumped whenever the saved copy may be behind the server (a share or claim
  /// wrote a ticket into it, or a caller knows tickets changed). A download
  /// that was already under way then starts over instead of saving old QRs.
  int _stale = 0;

  /// Downloads every upcoming ticket (up to [offlineLimit]) to the device.
  /// Calls while a download is running share it (one request chain, not nine).
  /// Pass [changed] when tickets just changed on the server (a purchase, a
  /// push), so a download that started before the change is not trusted.
  /// A failed or malformed page leaves the saved tickets as they were.
  Future<bool> syncOffline({bool changed = false}) {
    if (AppConfig.useMockData) return Future.value(true);
    if (changed) _stale++;
    return _syncing ??= _sync().whenComplete(() => _syncing = null);
  }

  Future<bool> _sync() async {
    for (var attempt = 0; attempt < 3; attempt++) {
      final stale = _stale;
      final session = _storage.sessionEpoch;
      final all = await _download();
      if (all == null) return false;
      // Signed out while downloading: never write one person's tickets back.
      if (session != _storage.sessionEpoch) return false;
      if (stale != _stale) continue;
      await _saveCache(all);
      return true;
    }
    return false;
  }

  /// Every upcoming ticket, or null when any page failed or was malformed.
  Future<List<TicketModel>?> _download() async {
    final all = <TicketModel>[];
    for (var page = 1; all.length < offlineLimit; page++) {
      final r = (await _api.request(Endpoints.myTickets, query: {'scope': 'upcoming', 'page': '$page', 'limit': '50'}))
          .parse((d) => Paged.fromJson(d, TicketModel.fromJson));
      if (!r.isOk) return null;
      final p = r.data!;
      all.addAll(p.items);
      if (p.items.isEmpty || all.length >= p.total) break;
    }
    return all;
  }

  Future<void> _saveCache(List<TicketModel> items) => _storage.setJson(StorageKeys.ticketCache, {
        'savedAt': DateTime.now().toUtc().toIso8601String(),
        'items': items.map((t) => t.toJson()).toList(),
      });

  /// Writes tickets the server just returned (after a share, a claim, opening a
  /// link) straight into the saved copy, so the QR at the gate is the new one
  /// even if the full download that follows never completes.
  Future<void> _mergeIntoCache(Iterable<TicketModel> fresh) async {
    try {
      final saved = _storage.getJson(StorageKeys.ticketCache);
      final items = ((saved?['items'] as List?) ?? const []).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
      for (final t in fresh) {
        if (t.id.isEmpty) continue;
        final i = items.indexWhere((e) => (e['ticketId'] ?? e['id'])?.toString() == t.id);
        // Fully given away (or cancelled): nothing left to show at the gate.
        final gone = t.status == 'transferred' || t.status == 'cancelled' || t.quantity <= 0;
        if (gone) {
          if (i >= 0) items.removeAt(i);
        } else if (i >= 0) {
          items[i] = t.toJson();
        } else {
          items.insert(0, t.toJson());
        }
      }
      _stale++;
      await _storage.setJson(StorageKeys.ticketCache, {
        'savedAt': saved?['savedAt'] ?? DateTime.now().toUtc().toIso8601String(),
        'items': items,
      });
    } catch (_) {
      // The saved copy is a convenience; the full download follows.
    }
  }

  // The saved tickets are decoded once per write, not on every read (this is
  // read from build methods). Keyed on the stored text itself, so any write or
  // sign-out, from anywhere, invalidates it.
  String? _memoRaw;
  List<TicketModel>? _memoTickets;
  DateTime? _memoSavedAt;

  void _readCache() {
    final raw = _storage.getString(StorageKeys.ticketCache);
    if (raw == _memoRaw) return;
    _memoRaw = raw;
    _memoTickets = null;
    _memoSavedAt = null;
    if (raw == null) return;
    try {
      final m = jsonDecode(raw) as Map;
      _memoSavedAt = DateTime.tryParse((m['savedAt'] ?? '').toString())?.toLocal();
      final items = m['items'] as List?;
      // Offline copies can never be shared (that needs the server).
      _memoTickets = items == null
          ? null
          : List.unmodifiable(items.map((e) => TicketModel.fromJson({...Map<String, dynamic>.from(e as Map), 'transferableUnits': 0})));
    } catch (_) {
      _memoTickets = null;
    }
  }

  /// Tickets saved on this phone (read-only list), or null when none were saved.
  List<TicketModel>? cachedTickets() {
    _readCache();
    return _memoTickets;
  }

  DateTime? get cacheSavedAt {
    _readCache();
    return _memoSavedAt;
  }

  /// Share [quantity] unused units: to a phone number, or as a link when [phone] is null.
  Future<ApiResult<TicketShareResult>> share(TicketModel t, int quantity, {String? phone}) async {
    final r = await shareMany(t, [ShareRecipient(phone: phone, quantity: quantity)]);
    if (!r.isOk) return r.cast();
    if (r.data!.shares.isEmpty) return const ApiResult.fail(ApiResult.badResponse, code: 'BAD_RESPONSE');
    return ApiResult.ok(r.data!.shares.first);
  }

  /// Share with several people in one request (one QR each). The sender's new
  /// QR is saved on the phone at once; the full offline copy refreshes behind.
  Future<ApiResult<MultiShareResult>> shareMany(TicketModel t, List<ShareRecipient> to) async {
    if (AppConfig.useMockData) return ApiResult.ok(_mockShare(t, to));
    final r = (await _api.request(Endpoints.shareTicket, method: Method.post, body: {
      'ticketId': t.id,
      'recipients': to.map((x) => x.toJson()).toList(),
    }))
        .parse((data) {
      final d = data as Map<String, dynamic>;
      final ticket = TicketModel.fromJson(d['ticket'] as Map<String, dynamic>);
      final shares = (d['transfers'] as List).cast<Map<String, dynamic>>().map((x) => TicketShareResult(
            TransferModel.fromJson(x),
            ticket,
            x['shareUrl']?.toString(),
            x['code']?.toString(),
            x['delivered'] == true,
            whatsapp: x['whatsapp'] == true,
            openUrl: x['openUrl']?.toString(),
          )).toList();
      return MultiShareResult(shares, ticket);
    });
    if (!r.isOk) return r;
    unawaited(_rememberRecipients(to));
    // The sender's QR changed: save the new one now, then refresh everything.
    await _mergeIntoCache([r.data!.ticket]);
    unawaited(syncOffline());
    return r;
  }

  MultiShareResult _mockShare(TicketModel t, List<ShareRecipient> to) {
    final total = to.fold<int>(0, (n, x) => n + x.quantity);
    final left = t.quantity - total;
    final ticket = TicketModel.fromJson({
      ...t.toJson(),
      'quantity': left,
      'entryTotal': t.entryTotal - total,
      'transferableUnits': t.transferableUnits - total,
      'status': left == 0 ? 'transferred' : t.status,
    });
    var i = 0;
    final shares = to.map((x) {
      final link = x.phone == null;
      final code = link ? 'DEMO${(DateTime.now().millisecondsSinceEpoch + i++).toRadixString(36).toUpperCase()}' : null;
      return TicketShareResult(
        TransferModel(
          id: 'demo-${i++}', direction: 'sent', status: link ? 'pending' : 'claimed', quantity: x.quantity,
          eventTitle: t.eventTitle, method: link ? 'link' : 'phone', counterpart: link ? 'Anyone with the link' : x.label,
        ),
        ticket,
        code == null ? null : 'https://gatepass.app/t/$code',
        code,
        !link,
      );
    }).toList();
    unawaited(_rememberRecipients(to));
    return MultiShareResult(shares, ticket);
  }

  /// People you've shared with, newest first (on this phone only).
  List<ShareRecipient> recentRecipients() {
    final items = _storage.getJson(StorageKeys.recentRecipients)?['items'] as List? ?? const [];
    return items
        .whereType<Map>()
        .map((e) => ShareRecipient(phone: e['phone']?.toString(), name: e['name']?.toString()))
        .where((r) => isIndianMobile(r.phone))
        .toList();
  }

  Future<void> _rememberRecipients(List<ShareRecipient> to) async {
    final fresh = to.where((x) => x.phone != null).toList();
    if (fresh.isEmpty) return;
    final keep = [
      ...fresh,
      ...recentRecipients().where((r) => !fresh.any((f) => f.phone == r.phone)),
    ].take(12).map((r) => {'phone': r.phone, if (r.name != null) 'name': r.name}).toList();
    await _storage.setJson(StorageKeys.recentRecipients, {'items': keep});
  }

  /// What a WhatsApp link (/r/<id>) or a push points at, for the signed-in
  /// person: their ticket, or tickets waiting for them to claim.
  Future<ApiResult<OpenResult>> open(String id) async {
    if (AppConfig.useMockData) {
      final w = MockData.waiting.where((t) => t.id == id && t.canClaim);
      return ApiResult.ok(w.isNotEmpty ? OpenResult.claim(w.first) : OpenResult.ticket(MockData.tickets.first));
    }
    final r = (await _api.request(Endpoints.openTicket(id))).parse((data) {
      final d = data as Map<String, dynamic>;
      if (d['kind'] == 'claim') return OpenResult.claim(TransferModel.fromJson(d['transfer'] as Map<String, dynamic>));
      return OpenResult.ticket(TicketModel.fromJson((d['ticket'] ?? d) as Map<String, dynamic>));
    });
    final ticket = r.data?.ticket;
    if (ticket != null) {
      // It's theirs: keep it on the phone for the gate.
      await _mergeIntoCache([ticket]);
      unawaited(syncOffline());
    }
    return r;
  }

  /// Tickets sent to this number, waiting (QR hidden) for a tap on Claim.
  Future<ApiResult<List<TransferModel>>> waiting() async {
    if (AppConfig.useMockData) return ApiResult.ok(MockData.waiting.where((t) => t.canClaim).toList());
    final r = await _api.request(Endpoints.transfers, query: {'direction': 'received', 'limit': '50'});
    return r.parse((d) => Paged.fromJson(d, TransferModel.fromJson).items.where((t) => t.canClaim).toList());
  }

  /// One tap: the tickets become yours, with their own QR.
  Future<ApiResult<TicketModel>> claimTransfer(String transferId) async {
    if (AppConfig.useMockData) {
      final i = MockData.waiting.indexWhere((t) => t.id == transferId);
      if (i >= 0) MockData.waiting.removeAt(i);
      return ApiResult.ok(MockData.tickets.first);
    }
    final r = await _api.request(Endpoints.claimTransfer(transferId), method: Method.post);
    return _claimed(r);
  }

  Future<ApiResult<SharePreview>> preview(String code) async {
    final r = await _api.request(Endpoints.sharedTicket, query: {'code': code});
    return r.parse((d) => SharePreview.fromJson(d as Map<String, dynamic>));
  }

  Future<ApiResult<TicketModel>> claim(String code) async {
    final r = await _api.request(Endpoints.claimTicket, method: Method.post, body: {'code': code.trim()});
    return _claimed(r);
  }

  /// A claim answered with the new ticket: save its QR on the phone now, and
  /// refresh the rest behind (the screen doesn't wait for a full download).
  Future<ApiResult<TicketModel>> _claimed(ApiResult<dynamic> raw) async {
    final r = raw.parse((d) => TicketModel.fromJson((d as Map<String, dynamic>)['ticket'] as Map<String, dynamic>));
    if (!r.isOk) return r;
    await _mergeIntoCache([r.data!]);
    unawaited(syncOffline());
    return r;
  }

  Future<ApiResult<TransferModel>> claimBack(String transferId) async {
    final r = (await _api.request(Endpoints.claimBack, method: Method.post, body: {'transferId': transferId}))
        .parse((d) => TransferModel.fromJson(d as Map<String, dynamic>));
    // The tickets came back with a new QR; the answer doesn't carry it, so download behind.
    if (r.isOk) unawaited(syncOffline(changed: true));
    return r;
  }

  Future<ApiResult<Paged<TransferModel>>> transfers({String direction = 'sent', int page = 1}) async {
    if (AppConfig.useMockData) return const ApiResult.ok(Paged([]));
    final r = await _api.request(Endpoints.transfers, query: {'direction': direction, 'page': '$page'});
    return r.parse((d) => Paged.fromJson(d, TransferModel.fromJson));
  }

  /// Signed, short-lived link to an .xlsx of purchases, tickets, shared and received.
  Future<ApiResult<String>> exportLink() async {
    final r = await _api.request(Endpoints.exportLink, method: Method.post);
    return r.parse((d) {
      final url = (d as Map<String, dynamic>)['url'];
      if (url is! String || url.isEmpty) throw const FormatException('No export link');
      return url;
    });
  }
}
