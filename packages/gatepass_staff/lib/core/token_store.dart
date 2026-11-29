import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Session tokens, kept in the Keychain / Android Keystore.
abstract class TokenStore {
  String? get accessToken;
  String? get refreshToken;

  /// The phone's secure storage could not be read. This is NOT "signed out":
  /// the tokens may well be there. The app opens from its saved copy and
  /// tries the read again on the next request.
  bool get unreadable;
  Future<void> load();
  Future<void> save({required String accessToken, required String refreshToken});
  Future<void> clear();
}

/// How the store reads one key from the keystore (tests swap in a failing one).
typedef SecureRead = Future<String?> Function(String key);

class SecureTokenStore implements TokenStore {
  SecureTokenStore([FlutterSecureStorage? storage, SecureRead? read])
      : _s = storage ?? const FlutterSecureStorage(),
        _readOverride = read;
  final FlutterSecureStorage _s;
  final SecureRead? _readOverride;
  String? _access;
  String? _refresh;
  bool _unreadable = false;

  @override
  String? get accessToken => _access;
  @override
  String? get refreshToken => _refresh;
  @override
  bool get unreadable => _unreadable;

  Future<String?> _read(String key) => _readOverride != null ? _readOverride(key) : _s.read(key: key);

  /// Reads the saved session. A keystore that throws (it does, now and then,
  /// right after boot or a restore) is tried three times; if it still fails
  /// the tokens in memory are left alone and [unreadable] is set, so nobody
  /// is treated as signed out because of it.
  @override
  Future<void> load() async {
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        final a = await _read('gpo_access');
        final r = await _read('gpo_refresh');
        _access = a;
        _refresh = r;
        _unreadable = false;
        return;
      } catch (_) {
        if (attempt < 2) await Future<void>.delayed(Duration(milliseconds: 120 * (attempt + 1)));
      }
    }
    _unreadable = _access == null && _refresh == null;
  }

  @override
  Future<void> save({required String accessToken, required String refreshToken}) async {
    _access = accessToken;
    _refresh = refreshToken;
    _unreadable = false;
    try {
      await _s.write(key: 'gpo_access', value: accessToken);
      await _s.write(key: 'gpo_refresh', value: refreshToken);
    } catch (_) {
      // The keystore refused the write: the session still works until the app closes.
    }
  }

  @override
  Future<void> clear() async {
    _access = _refresh = null;
    _unreadable = false;
    try {
      await _s.delete(key: 'gpo_access');
      await _s.delete(key: 'gpo_refresh');
    } catch (_) {
      // Nothing more to do: the tokens are gone from memory.
    }
  }
}

/// For tests and demo mode.
class MemoryTokenStore implements TokenStore {
  @override
  String? accessToken;
  @override
  String? refreshToken;
  @override
  bool get unreadable => false;
  @override
  Future<void> load() async {}
  @override
  Future<void> save({required String accessToken, required String refreshToken}) async {
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
  }

  @override
  Future<void> clear() async => accessToken = refreshToken = null;
}
