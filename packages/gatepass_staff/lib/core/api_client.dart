import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';

import 'config.dart';
import 'token_store.dart';

/// Typed success/failure: the data layer never throws to the UI.
class ApiResult<T> {
  const ApiResult.ok(this.data, {this.statusCode = 200})
      : error = null,
        code = null;
  const ApiResult.fail(this.error, {this.statusCode = 0, this.code}) : data = null;

  /// A 2xx answer that isn't ours (venue Wi-Fi sign-in page, a proxy's error
  /// page) or isn't the shape the app expects. Counts as "no answer".
  ApiResult.badResponse() : this.fail(badResponseMessage, code: badResponseCode);

  static const badResponseMessage = 'The server’s answer could not be read. Check your connection and try again.';
  static const badResponseCode = 'BAD_RESPONSE';

  final T? data;
  final String? error;
  final String? code;
  final int statusCode;

  bool get isOk => error == null;

  /// No answer from the server (offline, timeout): the gate falls back to
  /// checking tickets on the device.
  bool get isNetworkError => !isOk && statusCode == 0;

  /// The server couldn't decide right now (offline, overloaded, rate-limited,
  /// or erroring). A scanner should check the ticket on the phone instead of
  /// showing "invalid" to a guest with a real ticket.
  bool get isUnavailable => !isOk && (statusCode == 0 || statusCode == 429 || statusCode >= 500);

  ApiResult<R> cast<R>() => ApiResult<R>.fail(error, statusCode: statusCode, code: code);

  /// Turns the raw answer into a model. An answer of the wrong shape becomes
  /// an "unavailable" failure rather than an exception: the scanner then
  /// checks on the phone and screens show error + retry.
  ApiResult<R> map<R>(R Function(T data) f) {
    if (!isOk) return cast<R>();
    try {
      return ApiResult.ok(f(data as T), statusCode: statusCode);
    } catch (_) {
      return ApiResult<R>.badResponse();
    }
  }
}

enum Method { get, post, put, delete }

/// How an attempt to renew the session went.
enum _Renewal {
  renewed,

  /// The refresh endpoint itself said 401: the session is over.
  ended,

  /// No usable answer (offline, timeout, 5xx, sign-in page): the session stays.
  unavailable,
}

/// JSON client: bearer auth, single-flight refresh on 401, session expiry.
///
/// The session ends ONLY when the refresh endpoint answers a definite 401.
/// Anything else that goes wrong while renewing is reported as "unavailable"
/// (status 0 or 503), never as 401, so no screen signs anyone out for it.
class ApiClient {
  ApiClient(this._tokens, {http.Client? client, this.appVersion = '0.1.0'}) : _client = client ?? http.Client();

  final TokenStore _tokens;
  final http.Client _client;
  final String appVersion;

  /// Called once when the refresh token is rejected (the session is over).
  void Function()? onSessionExpired;
  Future<_Renewal>? _refreshing;

  static const _ended = ApiResult<Never>.fail('Your session has ended. Please sign in again.', statusCode: 401, code: 'UNAUTHENTICATED');
  static const _cantRenew = ApiResult<Never>.fail('Can’t reach the server right now. Check your connection.', code: 'AUTH_UNAVAILABLE');
  static const _cantRenewBusy =
      ApiResult<Never>.fail('The server is busy right now. Please try again in a moment.', statusCode: 503, code: 'AUTH_UNAVAILABLE');
  static const _unreadable =
      ApiResult<Never>.fail('This phone could not read your saved sign-in. Try again in a moment.', code: 'SESSION_UNREADABLE');

  Map<String, String> _headers() => {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'platform': defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android',
        'app-version': appVersion,
        'x-client': 'organiser',
        if (_tokens.accessToken != null) 'Authorization': 'Bearer ${_tokens.accessToken}',
      };

  /// The keystore failed at launch: read it again before sending a request
  /// that needs the session. False when it still can't be read.
  Future<bool> _sessionReadable() async {
    if (!_tokens.unreadable) return true;
    await _tokens.load();
    return !_tokens.unreadable;
  }

  ApiResult<R> _afterRenewal<R>(_Renewal r) =>
      (r == _Renewal.ended ? _ended : (_lastRenewalStatus >= 500 || _lastRenewalStatus == 429 ? _cantRenewBusy : _cantRenew)).cast<R>();

  /// [auth] false for the calls made before there is a session (send code, sign in).
  Future<ApiResult<dynamic>> request(
    String path, {
    Method method = Method.get,
    Map<String, dynamic>? body,
    Map<String, String>? query,
    Duration? timeout,
    bool retryOnAuth = true,
    bool auth = true,
  }) async {
    if (auth && !await _sessionReadable()) return _unreadable;
    final uri = Uri.parse('${VendorConfig.baseUrl}$path').replace(queryParameters: query);
    final hadToken = _tokens.accessToken != null;
    final limit = timeout ?? VendorConfig.networkTimeout;
    try {
      final payload = body == null ? null : jsonEncode(body);
      final res = await switch (method) {
        Method.get => _client.get(uri, headers: _headers()),
        Method.post => _client.post(uri, headers: _headers(), body: payload),
        Method.put => _client.put(uri, headers: _headers(), body: payload),
        Method.delete => _client.delete(uri, headers: _headers(), body: payload),
      }
          .timeout(limit);
      if (res.statusCode == 401 && hadToken && retryOnAuth) {
        // A quick call (a scan) renews with its own short limit, so one scan
        // can't hang for the full network timeout.
        final renewal = await _refresh(limit);
        if (renewal == _Renewal.renewed) return await request(path, method: method, body: body, query: query, timeout: timeout, retryOnAuth: false);
        return _afterRenewal(renewal);
      }
      return _parse(res.statusCode, res.bodyBytes);
    } on TimeoutException {
      return const ApiResult.fail('No response from the server. Check your connection.');
    } on http.ClientException {
      return const ApiResult.fail('No internet connection.');
    } catch (_) {
      return const ApiResult.fail('No internet connection.');
    }
  }

  /// One file as multipart/form-data (field "file"). Same auth and refresh rules.
  Future<ApiResult<dynamic>> upload(String path, Uint8List bytes, {required String filename, required String mime, bool retryOnAuth = true}) async {
    if (!await _sessionReadable()) return _unreadable;
    final uri = Uri.parse('${VendorConfig.baseUrl}$path');
    final hadToken = _tokens.accessToken != null;
    try {
      final req = http.MultipartRequest('POST', uri)
        ..headers.addAll(_headers()..remove('Content-Type'))
        ..files.add(http.MultipartFile.fromBytes('file', bytes, filename: filename, contentType: MediaType.parse(mime)));
      final res = await http.Response.fromStream(await _client.send(req).timeout(const Duration(seconds: 90)));
      if (res.statusCode == 401 && hadToken && retryOnAuth) {
        final renewal = await _refresh(VendorConfig.networkTimeout);
        if (renewal == _Renewal.renewed) return await upload(path, bytes, filename: filename, mime: mime, retryOnAuth: false);
        return _afterRenewal(renewal);
      }
      if (res.statusCode == 413) return const ApiResult.fail('That picture is too big. Pictures can be up to 5 MB.', statusCode: 413);
      return _parse(res.statusCode, res.bodyBytes);
    } on TimeoutException {
      return const ApiResult.fail('The upload took too long. Check your connection.');
    } catch (_) {
      return const ApiResult.fail('Could not upload. Check your connection.');
    }
  }

  /// Raw bytes (report downloads). Same auth and refresh rules.
  Future<ApiResult<Uint8List>> download(String path, {bool retryOnAuth = true}) async {
    if (!await _sessionReadable()) return _unreadable.cast();
    final uri = Uri.parse('${VendorConfig.baseUrl}$path');
    final hadToken = _tokens.accessToken != null;
    try {
      final res = await _client.get(uri, headers: _headers()..['Accept'] = '*/*').timeout(const Duration(seconds: 60));
      if (res.statusCode == 401 && hadToken && retryOnAuth) {
        final renewal = await _refresh(VendorConfig.networkTimeout);
        if (renewal == _Renewal.renewed) return await download(path, retryOnAuth: false);
        return _afterRenewal(renewal);
      }
      if (res.statusCode >= 200 && res.statusCode < 300) return ApiResult.ok(res.bodyBytes, statusCode: res.statusCode);
      return _parse(res.statusCode, res.bodyBytes).cast<Uint8List>();
    } catch (_) {
      return const ApiResult.fail('Could not download the file. Check your connection.');
    }
  }

  /// Every answer from our server is `{success: true, data: …}`. A 2xx that
  /// isn't (a Wi-Fi sign-in page, a proxy's page) is not an answer at all.
  static ApiResult<dynamic> _parse(int status, List<int> bytes) {
    dynamic decoded;
    var readable = true;
    try {
      decoded = bytes.isEmpty ? null : jsonDecode(utf8.decode(bytes));
    } catch (_) {
      decoded = null;
      readable = false;
    }
    if (status >= 200 && status < 300) {
      if (decoded is Map && decoded['success'] == true) return ApiResult.ok(decoded['data'], statusCode: status);
      if (bytes.isEmpty && readable) return ApiResult.ok(null, statusCode: status); // 204
      return ApiResult<dynamic>.badResponse();
    }
    String? code;
    var msg = status >= 500 ? 'Something went wrong on the server. Please try again.' : 'Request failed ($status)';
    if (decoded is Map && decoded['error'] is Map) {
      final err = decoded['error'] as Map;
      code = err['code']?.toString();
      if (err['message'] != null && status < 500) msg = err['message'].toString();
    }
    if (status == 403 && code == null) msg = 'This account doesn’t have access to that.';
    return ApiResult.fail(msg, statusCode: status, code: code);
  }

  /// HTTP status of the last refresh attempt (0: no answer).
  int _lastRenewalStatus = 0;

  /// Renews the session; shared by every request that hit a 401 at the same
  /// time. A caller with a short [limit] stops waiting after it (the renewal
  /// itself carries on for the others).
  Future<_Renewal> _refresh(Duration limit) {
    final running = _refreshing ??= _renew(limit).whenComplete(() => _refreshing = null);
    return running.timeout(limit, onTimeout: () => _Renewal.unavailable);
  }

  Future<_Renewal> _renew(Duration limit) async {
    _lastRenewalStatus = 0;
    try {
      final rt = _tokens.refreshToken;
      if (rt == null) {
        // An access token with no refresh token can't be renewed: only a
        // readable, empty store means the session is really gone.
        if (_tokens.unreadable) return _Renewal.unavailable;
        await _expire();
        return _Renewal.ended;
      }
      final res = await _client
          .post(Uri.parse('${VendorConfig.baseUrl}api/auth/refresh'),
              headers: {'Content-Type': 'application/json', 'Accept': 'application/json'}, body: jsonEncode({'refreshToken': rt}))
          .timeout(limit < VendorConfig.networkTimeout ? limit : VendorConfig.networkTimeout);
      _lastRenewalStatus = res.statusCode;
      final r = _parse(res.statusCode, res.bodyBytes);
      final d = r.data;
      if (r.isOk && d is Map && d['accessToken'] is String && d['refreshToken'] is String) {
        await _tokens.save(accessToken: d['accessToken'] as String, refreshToken: d['refreshToken'] as String);
        return _Renewal.renewed;
      }
      if (res.statusCode == 401) {
        await _expire();
        return _Renewal.ended;
      }
      if (r.isOk) _lastRenewalStatus = 0; // 2xx but not ours
      return _Renewal.unavailable;
    } catch (_) {
      return _Renewal.unavailable; // network trouble: keep the session
    }
  }

  Future<void> _expire() async {
    await _tokens.clear();
    onSessionExpired?.call();
  }
}
