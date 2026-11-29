import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:path_provider/path_provider.dart';

/// What a scanner keeps on the phone so the gate works with no connection:
/// the event's offline list, entries used on this device, scans waiting to
/// upload, and conflicts the server reported after syncing.
abstract class GateStore {
  Future<String> deviceId();
  Future<Map<String, dynamic>?> manifest(String eventId);
  Future<void> saveManifest(String eventId, Map<String, dynamic> m);
  /// Entries admitted on this device per ticket (or ticket|day for passes).
  Future<int> localUsed(String key);
  Future<void> setLocalUsed(String key, int used);
  Future<void> clearLocalUsed(String eventId);
  /// One admitted scan in one write: adds [used] (key → entries) to what this
  /// device has let in and, when given, puts [scan] in the upload queue.
  Future<void> admit(Map<String, int> used, {Map<String, dynamic>? scan});
  /// After a fresh list: this event's usage becomes exactly [used], in one write.
  Future<void> replaceLocalUsed(String eventId, Map<String, int> used);
  Future<List<Map<String, dynamic>>> queue();
  /// How many scans wait to upload (no copy of the queue).
  Future<int> queueLength();
  Future<void> enqueue(Map<String, dynamic> scan);
  Future<void> dequeue(Iterable<String> localIds);
  Future<List<Map<String, dynamic>>> conflicts();
  Future<void> addConflict(Map<String, dynamic> c);
  Future<void> clearConflicts();
  /// Small copies for opening the app with no signal (who's signed in, the event list). Null when none.
  Future<Map<String, dynamic>?> saved(String key);
  /// Saves [value] under [key]; null removes it.
  Future<void> save(String key, Map<String, dynamic>? value);
}

/// In memory (tests and demo mode).
class MemoryGateStore implements GateStore {
  final _manifests = <String, Map<String, dynamic>>{};
  final _used = <String, int>{};
  final _queue = <Map<String, dynamic>>[];
  final _conflicts = <Map<String, dynamic>>[];
  @override
  Future<String> deviceId() async => 'test-device';
  @override
  Future<Map<String, dynamic>?> manifest(String eventId) async => _manifests[eventId];
  @override
  Future<void> saveManifest(String eventId, Map<String, dynamic> m) async => _manifests[eventId] = m;
  @override
  Future<int> localUsed(String key) async => _used[key] ?? 0;
  @override
  Future<void> setLocalUsed(String key, int used) async => _used[key] = used;
  @override
  Future<void> clearLocalUsed(String eventId) async => _used.removeWhere((k, _) => k.startsWith('$eventId:'));
  @override
  Future<void> admit(Map<String, int> used, {Map<String, dynamic>? scan}) async {
    used.forEach((k, n) => _used[k] = (_used[k] ?? 0) + n);
    if (scan != null) _queue.add(scan);
  }

  @override
  Future<void> replaceLocalUsed(String eventId, Map<String, int> used) async {
    _used.removeWhere((k, _) => k.startsWith('$eventId:'));
    _used.addAll(used);
  }

  @override
  Future<List<Map<String, dynamic>>> queue() async => List.of(_queue);
  @override
  Future<int> queueLength() async => _queue.length;
  @override
  Future<void> enqueue(Map<String, dynamic> scan) async => _queue.add(scan);
  @override
  Future<void> dequeue(Iterable<String> localIds) async {
    final ids = localIds.toSet();
    _queue.removeWhere((q) => ids.contains(q['localId']));
  }

  @override
  Future<List<Map<String, dynamic>>> conflicts() async => List.of(_conflicts);
  @override
  Future<void> addConflict(Map<String, dynamic> c) async => _conflicts.insert(0, c);
  @override
  Future<void> clearConflicts() async => _conflicts.clear();
  final _saved = <String, Map<String, dynamic>>{};
  @override
  Future<Map<String, dynamic>?> saved(String key) async => _saved[key];
  @override
  Future<void> save(String key, Map<String, dynamic>? value) async => value == null ? _saved.remove(key) : _saved[key] = value;
}

/// JSON files in the app's private documents folder. Every write goes through
/// one queue and is atomic (temp file + rename), so a crash mid-write can't
/// lose the upload queue and two downloads of the same list can't collide.
class FileGateStore implements GateStore {
  FileGateStore([this._dirOverride]);
  final Directory? _dirOverride;
  Directory? _dir;
  Map<String, dynamic>? _state;
  Future<Map<String, dynamic>>? _loading;
  Future<void> _lock = Future.value();

  Future<Directory> _root() async {
    if (_dir != null) return _dir!;
    final base = _dirOverride ?? Directory('${(await getApplicationDocumentsDirectory()).path}/gate');
    await base.create(recursive: true);
    return _dir = base;
  }

  Future<Map<String, dynamic>> _load() {
    final s = _state;
    if (s != null) return Future.value(s);
    return _loading ??= _read().whenComplete(() => _loading = null);
  }

  static Map<String, dynamic> _decode(String text) {
    final j = jsonDecode(text);
    if (j is! Map) throw const FormatException('state is not an object');
    final s = Map<String, dynamic>.from(j);
    if ((s['used'] ?? const {}) is! Map || (s['queue'] ?? const []) is! List || (s['conflicts'] ?? const []) is! List) {
      throw const FormatException('state has the wrong shape');
    }
    return s;
  }

  Future<Map<String, dynamic>> _read() async {
    final dir = await _root();
    final f = File('${dir.path}/state.json');
    Map<String, dynamic>? s;
    String? lost;
    if (f.existsSync()) {
      try {
        s = _decode(await f.readAsString());
      } catch (_) {
        // Unreadable: never start again from nothing without saying so. Keep
        // the bad file (support can recover scans from it) and try the copy a
        // write leaves behind when the app dies between writing and renaming.
        final aside = 'state.corrupt-${DateTime.now().millisecondsSinceEpoch}.json';
        try {
          await f.rename('${dir.path}/$aside');
        } catch (_) {}
        final tmp = File('${dir.path}/state.json.tmp');
        if (tmp.existsSync()) {
          try {
            s = _decode(await tmp.readAsString());
          } catch (_) {}
        }
        lost = s == null
            ? 'This phone’s saved scans could not be read. Scans that had not uploaded may be missing. A copy was kept ($aside): tell your supervisor.'
            : 'This phone’s saved scans were damaged and were restored from a backup copy. Check that recent scans uploaded ($aside was kept).';
      }
    }
    s ??= {};
    s.putIfAbsent('used', () => <String, dynamic>{});
    s.putIfAbsent('queue', () => <dynamic>[]);
    s.putIfAbsent('conflicts', () => <dynamic>[]);
    if (lost != null) {
      (s['conflicts'] as List).insert(0, {'eventId': null, 'at': DateTime.now().toUtc().toIso8601String(), 'message': lost, 'ticket': '', 'kind': 'storage'});
    }
    _state = s;
    if (lost != null) unawaited(_mutate((_) {})); // put the notice (and the restored state) on disk
    return s;
  }

  /// Runs [f] after every write already waiting.
  Future<T> _serial<T>(Future<T> Function() f) {
    final done = _lock.then((_) => f());
    _lock = done.then((_) {}, onError: (_) {});
    return done;
  }

  Future<T> _mutate<T>(T Function(Map<String, dynamic> s) f) => _serial(() async {
        final s = await _load();
        final out = f(s);
        await _write('state.json', s);
        return out;
      });

  Future<void> _write(String name, Object json) async {
    final dir = await _root();
    final tmp = File('${dir.path}/$name.tmp');
    await tmp.writeAsString(jsonEncode(json), flush: true);
    await tmp.rename('${dir.path}/$name');
  }

  @override
  Future<String> deviceId() async {
    final s = await _load();
    final existing = s['deviceId'];
    if (existing is String) return existing;
    final r = Random.secure();
    final id = 'gpo-${List.generate(12, (_) => r.nextInt(256).toRadixString(16).padLeft(2, '0')).join()}';
    // Two callers at once must end up with the same id.
    return _mutate((s) => (s['deviceId'] ??= id) as String);
  }

  @override
  Future<Map<String, dynamic>?> manifest(String eventId) async {
    final f = File('${(await _root()).path}/manifest-$eventId.json');
    if (!f.existsSync()) return null;
    try {
      return Map<String, dynamic>.from(jsonDecode(await f.readAsString()) as Map);
    } catch (_) {
      return null;
    }
  }

  @override
  Future<void> saveManifest(String eventId, Map<String, dynamic> m) => _serial(() => _write('manifest-$eventId.json', m));

  @override
  Future<int> localUsed(String key) async => (((await _load())['used'] as Map)[key] as num?)?.toInt() ?? 0;

  @override
  Future<void> setLocalUsed(String key, int used) => _mutate((s) => (s['used'] as Map)[key] = used);

  @override
  Future<void> clearLocalUsed(String eventId) => _mutate((s) => (s['used'] as Map).removeWhere((k, _) => '$k'.startsWith('$eventId:')));

  @override
  Future<void> admit(Map<String, int> used, {Map<String, dynamic>? scan}) => _mutate((s) {
        final u = s['used'] as Map;
        used.forEach((k, n) => u[k] = ((u[k] as num?)?.toInt() ?? 0) + n);
        if (scan != null) (s['queue'] as List).add(scan);
      });

  @override
  Future<void> replaceLocalUsed(String eventId, Map<String, int> used) => _mutate((s) {
        (s['used'] as Map)
          ..removeWhere((k, _) => '$k'.startsWith('$eventId:'))
          ..addAll(used);
      });

  @override
  Future<List<Map<String, dynamic>>> queue() async => [for (final q in (await _load())['queue'] as List) Map<String, dynamic>.from(q as Map)];

  @override
  Future<int> queueLength() async => ((await _load())['queue'] as List).length;

  @override
  Future<void> enqueue(Map<String, dynamic> scan) => _mutate((s) => (s['queue'] as List).add(scan));

  @override
  Future<void> dequeue(Iterable<String> localIds) {
    final ids = localIds.toSet();
    if (ids.isEmpty) return Future.value();
    return _mutate((s) => (s['queue'] as List).removeWhere((q) => ids.contains((q as Map)['localId'])));
  }

  @override
  Future<List<Map<String, dynamic>>> conflicts() async => [for (final c in (await _load())['conflicts'] as List) Map<String, dynamic>.from(c as Map)];

  @override
  Future<void> addConflict(Map<String, dynamic> c) => _mutate((s) {
        final l = s['conflicts'] as List..insert(0, c);
        if (l.length > 200) l.removeRange(200, l.length);
      });

  @override
  Future<void> clearConflicts() => _mutate((s) => (s['conflicts'] as List).clear());

  @override
  Future<Map<String, dynamic>?> saved(String key) async {
    final f = File('${(await _root()).path}/saved-$key.json');
    if (!f.existsSync()) return null;
    try {
      return Map<String, dynamic>.from(jsonDecode(await f.readAsString()) as Map);
    } catch (_) {
      return null;
    }
  }

  @override
  Future<void> save(String key, Map<String, dynamic>? value) => _serial(() async {
        if (value != null) return _write('saved-$key.json', value);
        final f = File('${(await _root()).path}/saved-$key.json');
        if (f.existsSync()) await f.delete();
      });
}
