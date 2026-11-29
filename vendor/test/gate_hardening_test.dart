// Gate behaviours added in the v0.18 review: each one is a way a guest could
// be let in twice, kept waiting, or a scan lost.
import 'dart:convert';

import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:gatepass_organiser/gate/gate_controller.dart';
import 'package:gatepass_organiser/gate/offline_validator.dart';
import 'package:gatepass_staff/core/api_client.dart';
import 'package:gatepass_staff/data/demo_api.dart';
import 'package:gatepass_staff/data/models.dart';
import 'package:gatepass_staff/gate/gate_lists.dart';
import 'package:gatepass_staff/gate/gate_store.dart';
import 'package:gatepass_staff/gate/qr.dart';

const ev = '11111111-2222-4333-8444-555555555555';

late SimpleKeyPair keys;
late String pub;

Future<String> mint(String ticketId, {String nonce = 'AAAAAAAAAAAAAAAA'}) async {
  final body = 'GP2.${uuidToB64u(ticketId)}.${uuidToB64u(ev)}.$nonce';
  final sig = await Ed25519().sign(utf8.encode(body), keyPair: keys);
  return '$body.${toB64u(sig.bytes)}';
}

String tid(int n) => '00000000-0000-4000-8000-${n.toString().padLeft(12, '0')}';

Manifest manifest(List<Map<String, dynamic>> tickets) =>
    Manifest({'eventId': ev, 'publicKey': pub, 'generatedAt': DateTime.now().toIso8601String(), 'tickets': tickets});

Map<String, dynamic> row(String id, String token, {int used = 0, int total = 1, String status = 'active'}) =>
    {'id': id, 'h': sha256Hex(token), 'used': used, 'total': total, 'status': status, 'label': 'GA', 'date': null, 'season': null};

/// A server that turns every upload down (the scanner's access was removed).
class RefusingApi extends DemoVendorApi {
  RefusingApi() : super(latency: Duration.zero, role: Role.organiser);
  bool refuse = false;
  int uploads = 0;
  @override
  Future<ApiResult<List<SyncResult>>> sync(String eventId, String deviceId, List<Map<String, dynamic>> scans) async {
    uploads++;
    if (refuse) return const ApiResult.fail('You can’t scan at this event', statusCode: 403);
    return super.sync(eventId, deviceId, scans);
  }
}

void main() {
  const organiser = Me(id: 'o', name: 'Org', phone: '9000000001', role: Role.organiser);

  setUpAll(() async {
    keys = await Ed25519().newKeyPairFromSeed(List.filled(32, 9));
    pub = toB64u((await keys.extractPublicKey()).bytes);
  });
  setUp(GateLists.reset);

  group('offline list', () {
    test('a ticket that was passed on is on the list, so its old QR is refused with no network', () async {
      final v = OfflineValidator(MemoryGateStore());
      final old = await mint(tid(1));
      // What the server sends for a fully shared ticket: status transferred, and the hash of a QR nobody holds.
      final reissued = await mint(tid(1), nonce: 'BBBBBBBBBBBBBBBB');
      final m = manifest([row(tid(1), reissued, status: 'transferred')]);
      final r = await v.check(ev, m, old, 1);
      expect(r.admitted, isFalse);
      expect(r.result, ScanResult.invalid);
      // The same QR used to be admitted when the list simply left the ticket out.
      expect((await v.check(ev, manifest([]), old, 1)).admitted, isTrue);
    });

    test('a ticket not on the list lets in one person, once, even after a new list arrives', () async {
      final store = MemoryGateStore();
      final v = OfflineValidator(store);
      final fresh = await mint(tid(2));
      final scan = <String, dynamic>{'localId': 'a1', 'eventId': ev, 'qrToken': fresh, 'entries': 5, 'scannedAt': DateTime.now().toUtc().toIso8601String()};
      final r = await v.check(ev, manifest([]), fresh, 5, scan: scan);
      expect(r.admitted, isTrue);
      expect(r.message, startsWith('Admit 1.'));
      // The upload says one person went in, not the five that were asked for.
      expect((await store.queue()).single['entries'], 1);
      expect((await v.check(ev, manifest([]), fresh, 1)).result, ScanResult.alreadyUsed);

      // The scan uploads, a new list is installed (still without the ticket): the marker survives.
      await store.dequeue(['a1']);
      await v.rebuildLocalUsage(ev);
      expect((await v.check(ev, manifest([]), fresh, 1)).result, ScanResult.alreadyUsed);
    });

    test('an admit and its upload record are one write', () async {
      final store = MemoryGateStore();
      final v = OfflineValidator(store);
      final t = await mint(tid(3));
      final scan = <String, dynamic>{'localId': 'b1', 'eventId': ev, 'qrToken': t, 'entries': 1, 'scannedAt': DateTime.now().toUtc().toIso8601String()};
      expect((await v.check(ev, manifest([row(tid(3), t)]), t, 1, scan: scan)).admitted, isTrue);
      expect(await store.localUsed(OfflineValidator.usedKey(ev, tid(3))), 1);
      expect((await store.queue()).map((q) => q['localId']), ['b1']);
      // Refused scans queue nothing.
      final again = <String, dynamic>{'localId': 'b2', 'eventId': ev, 'qrToken': t, 'entries': 1, 'scannedAt': DateTime.now().toUtc().toIso8601String()};
      expect((await v.check(ev, manifest([row(tid(3), t)]), t, 1, scan: again)).admitted, isFalse);
      expect(await store.queueLength(), 1);
    });
  });

  group('scanner', () {
    Future<(DemoVendorApi, GateController, MemoryGateStore, void Function(Duration))> setup({DemoVendorApi? api}) async {
      var now = DateTime(2026, 11, 20, 19);
      final a = api ?? DemoVendorApi(latency: Duration.zero, role: Role.organiser);
      final store = MemoryGateStore();
      final g = GateController(api: a, store: store, eventId: DemoVendorApi.e1, me: organiser, autoSync: false, clock: () => now);
      await g.init();
      return (a, g, store, (Duration d) => now = now.add(d));
    }

    test('a QR held in front of the camera is read once, however long it stays', () async {
      final (api, g, _, wait) = await setup();
      final s = (await api.samples(DemoVendorApi.e1)).first;
      expect((await g.check(s.code))!.result, ScanResult.admitted);
      // The camera keeps reporting it for a minute: every sighting is ignored
      // (it used to be taken again after 4 seconds and flip to ALREADY USED).
      for (var i = 0; i < 240; i++) {
        wait(const Duration(milliseconds: 250));
        expect(await g.check(s.code), isNull);
      }
      expect(g.result.value!.result, ScanResult.admitted);
      // Out of view for a moment, then shown again: now it is a new scan.
      wait(GateController.sameCodeGap + const Duration(milliseconds: 100));
      expect((await g.check(s.code))!.result, ScanResult.alreadyUsed);
    });

    test('a ticket admitted online is not admitted again when the network drops', () async {
      final (api, g, _, _) = await setup();
      final s = (await api.samples(DemoVendorApi.e1)).first;
      final first = await g.check(s.code);
      expect(first!.admitted, isTrue);
      expect(first.offline, isFalse);
      api.offline = true; // the list on the phone was downloaded before that scan
      final second = await g.check(s.code, fromCamera: false);
      expect(second!.offline, isTrue);
      expect(second.result, ScanResult.alreadyUsed);
      expect(g.pending.value, 0);
    });

    test('once the server stops answering, scans are checked on the phone without calling it', () async {
      final (api, g, _, wait) = await setup();
      final list = await api.samples(DemoVendorApi.e1);
      api.offline = true;
      expect((await g.check(list[0].code))!.offline, isTrue);
      expect(g.online.value, isFalse);
      // The connection is back, but the scanner only finds out by probing in
      // the background: the next guest is still checked on the phone at once.
      api.offline = false;
      wait(const Duration(seconds: 1));
      final next = await g.check(list[1].code);
      expect(next!.offline, isTrue);
      await g.probe();
      expect(g.online.value, isTrue);
      expect(g.pending.value, 0); // the probe uploaded what was waiting
    });

    test('scans the server refuses to take stay on the phone and upload later', () async {
      final api = RefusingApi();
      final (_, g, store, wait) = await setup(api: api);
      final s = (await api.samples(DemoVendorApi.e1)).first;
      api.offline = true;
      expect((await g.check(s.code))!.admitted, isTrue);
      api.offline = false;
      api.refuse = true;
      await g.sync();
      // Not thrown away, not filed as a conflict: still queued, with the reason shown.
      expect(await store.queueLength(), 1);
      expect(g.pending.value, 1);
      expect(g.conflicts, isEmpty);
      expect(g.syncError.value, contains('kept on this phone'));
      // Not hammered every sync tick either.
      final before = api.uploads;
      await g.sync();
      expect(api.uploads, before);
      // Access restored: the scan goes up on the next try.
      api.refuse = false;
      wait(GateController.retryRefusedAfter + const Duration(seconds: 1));
      await g.sync();
      expect(await store.queueLength(), 0);
      expect(g.syncError.value, isNull);
    });
  });
}
