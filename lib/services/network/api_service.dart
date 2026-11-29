import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import '../../core/constants.dart';
import '../storage/token_store.dart';

/// Typed success/failure so repositories never throw to the UI.
class ApiResult<T> {
  final T? data;
  final String? error;
  /// Server error code (API spec §8.2), e.g. SOLD_OUT, PAYMENT_FAILED.
  final String? code;
  final int statusCode;
  /// Per-field validation messages from the server (`error.fields`).
  final Map<String, String>? fields;
  const ApiResult.ok(this.data, {this.statusCode = 200})
      : error = null,
        code = null,
        fields = null;
  const ApiResult.fail(this.error, {this.statusCode = 0, this.code, this.fields}) : data = null;
  bool get isOk => error == null;

  /// Re-type a failure (for repositories mapping one result into another).
  ApiResult<R> cast<R>() => ApiResult<R>.fail(error, statusCode: statusCode, code: code, fields: fields);

  /// No answer from the server at all (offline, timeout, DNS): the request may
  /// or may not have arrived. Never a reason to sign anyone out.
  bool get isNetworkError => !isOk && statusCode == 0;

  /// The server answered, but not with something the app can read.
  static const badResponse = 'GatePass sent an answer the app couldn’t read. Please try again.';

  /// Maps a successful payload into a model. A failure passes through, and a
  /// payload of the wrong shape (empty body, HTML from a proxy, a missing
  /// field) becomes a failure instead of an exception: repositories never throw.
  ApiResult<R> parse<R>(R Function(dynamic data) map) {
    if (!isOk) return cast<R>();
    try {
      return ApiResult<R>.ok(map(data), statusCode: statusCode);
    } catch (_) {
      return ApiResult<R>.fail(badResponse, statusCode: statusCode, code: 'BAD_RESPONSE');
    }
  }
}

enum Method { get, post, put, delete }

/// HTTP client: JSON + platform headers, bearer auth, transparent token
/// refresh on 401 (single-flight), and logout when the session can't be renewed.
class ApiService {
  ApiService(this._tokens, {http.Client? client, this.appVersion = '0.0.0'}) : _client = client ?? http.Client();

  final TokenStore _tokens;
  final http.Client _client;
  final String appVersion;

  /// Called once when the refresh token is rejected (session over). The app
  /// clears local state and routes to login (TRD §2.10).
  void Function()? onSessionExpired;

  Completer<_Refresh>? _refreshing;

  static const _expired = ApiResult<dynamic>.fail('Your session has expired. Please log in again.', statusCode: 401, code: 'UNAUTHENTICATED');
  // The session could not be renewed because the server could not be reached
  // (or was down): a network failure, never "session expired".
  static const _unreachable = ApiResult<dynamic>.fail('Couldn’t reach GatePass. Check your connection and try again.', code: 'NETWORK');

  /// Extra headers on every request (device-id, selected-city).
  Map<String, String> Function()? extraHeaders;

  Map<String, String> _headers({String? idempotencyKey}) => {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'platform': defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android',
        'app-version': appVersion,
        'accept-language': 'en',
        if (_tokens.accessToken != null) 'Authorization': 'Bearer ${_tokens.accessToken}',
        if (idempotencyKey != null) 'Idempotency-Key': idempotencyKey,
        ...?extraHeaders?.call(),
      };

  Future<ApiResult<dynamic>> request(
    String path, {
    Method method = Method.get,
    Map<String, dynamic>? body,
    Map<String, String>? query,
    String? idempotencyKey,
    bool retryOnAuth = true,
  }) async {
    final uri = Uri.parse('${AppConfig.baseUrl}$path').replace(queryParameters: query);
    final hadToken = _tokens.accessToken != null;
    try {
      final payload = body == null ? null : jsonEncode(body);
      final headers = _headers(idempotencyKey: idempotencyKey);
      final res = await switch (method) {
        Method.get => _client.get(uri, headers: headers),
        Method.post => _client.post(uri, headers: headers, body: payload),
        Method.put => _client.put(uri, headers: headers, body: payload),
        Method.delete => _client.delete(uri, headers: headers, body: payload),
      }
          .timeout(AppConfig.networkTimeout);

      if (res.statusCode == 401 && hadToken && retryOnAuth) {
        switch (await _refresh()) {
          case _Refresh.renewed:
            return await request(path, method: method, body: body, query: query, idempotencyKey: idempotencyKey, retryOnAuth: false);
          case _Refresh.rejected:
            return _expired;
          case _Refresh.unavailable:
            return _unreachable;
        }
      }
      return _parse(res);
    } on TimeoutException {
      return const ApiResult.fail('The request timed out. Check your connection and try again.');
    } on http.ClientException {
      return const ApiResult.fail('No internet connection. Check your network and try again.');
    } catch (_) {
      return const ApiResult.fail('Something went wrong. Please try again.');
    }
  }

  /// Multipart upload of one file (form `file` fields). Same auth/refresh rules.
  Future<ApiResult<dynamic>> upload(String path, List<int> bytes, String filename, {bool retryOnAuth = true}) async {
    final uri = Uri.parse('${AppConfig.baseUrl}$path');
    final hadToken = _tokens.accessToken != null;
    try {
      final req = http.MultipartRequest('POST', uri)
        ..headers.addAll(_headers()..remove('Content-Type'))
        ..files.add(http.MultipartFile.fromBytes('file', bytes, filename: filename));
      final res = await http.Response.fromStream(await _client.send(req).timeout(const Duration(seconds: 60)));
      if (res.statusCode == 401 && hadToken && retryOnAuth) {
        switch (await _refresh()) {
          case _Refresh.renewed:
            return await upload(path, bytes, filename, retryOnAuth: false);
          case _Refresh.rejected:
            return _expired;
          case _Refresh.unavailable:
            return _unreachable;
        }
      }
      return _parse(res);
    } on TimeoutException {
      return const ApiResult.fail('The upload timed out. Try a smaller file.');
    } on http.ClientException {
      return const ApiResult.fail('No internet connection. Check your network and try again.');
    } catch (_) {
      return const ApiResult.fail('Could not upload the file. Please try again.');
    }
  }

  ApiResult<dynamic> _parse(http.Response res) {
    dynamic decoded;
    var unreadable = false;
    try {
      decoded = res.bodyBytes.isEmpty ? null : jsonDecode(utf8.decode(res.bodyBytes));
    } catch (_) {
      decoded = null;
      unreadable = true;
    }
    // A 2xx can still carry an error envelope (202 PAYMENT_PENDING: paid, waiting for the bank).
    final envelopeError = decoded is Map && decoded['success'] == false;
    if (res.statusCode >= 200 && res.statusCode < 300 && !envelopeError) {
      // "OK" with a body that isn't JSON (a captive portal, a proxy error page):
      // a failure, not empty data. An empty body stays OK (endpoints with nothing to say).
      if (unreadable) return ApiResult.fail(ApiResult.badResponse, statusCode: res.statusCode, code: 'BAD_RESPONSE');
      final data = (decoded is Map && decoded['success'] == true) ? decoded['data'] : decoded;
      return ApiResult.ok(data, statusCode: res.statusCode);
    }
    String? code;
    Map<String, String>? fields;
    var msg = res.statusCode >= 500 ? 'Something went wrong. Please try again.' : 'Request failed (${res.statusCode})';
    if (decoded is Map && decoded['error'] is Map) {
      final err = decoded['error'] as Map;
      code = err['code']?.toString();
      if (err['message'] != null && res.statusCode < 500) msg = err['message'].toString();
      if (err['fields'] is Map) fields = (err['fields'] as Map).map((k, v) => MapEntry(k.toString(), v.toString()));
    }
    return ApiResult.fail(msg, statusCode: res.statusCode, code: code, fields: fields);
  }

  /// Exchanges the refresh token for a new pair. Concurrent 401s share one call.
  /// The session ends only when the refresh endpoint itself answers 401 (or
  /// there is no refresh token left); a timeout, no connection, a 5xx or an
  /// unreadable answer keeps the person signed in.
  Future<_Refresh> _refresh() async {
    final inFlight = _refreshing;
    if (inFlight != null) return inFlight.future;
    final c = _refreshing = Completer<_Refresh>();
    var out = _Refresh.unavailable;
    try {
      final rt = _tokens.refreshToken;
      if (rt != null) {
        final res = await _client
            .post(Uri.parse('${AppConfig.baseUrl}${Endpoints.refresh}'),
                headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
                body: jsonEncode({'refreshToken': rt}))
            .timeout(AppConfig.networkTimeout);
        final r = _parse(res);
        final d = r.data;
        final access = d is Map ? d['accessToken'] : null;
        final refresh = d is Map ? d['refreshToken'] : null;
        if (r.isOk && access is String && access.isNotEmpty && refresh is String && refresh.isNotEmpty) {
          await _tokens.save(accessToken: access, refreshToken: refresh);
          out = _Refresh.renewed;
        } else if (res.statusCode == 401) {
          await _expire();
          out = _Refresh.rejected;
        }
      } else {
        await _expire();
        out = _Refresh.rejected;
      }
    } catch (_) {
      out = _Refresh.unavailable; // network trouble: keep the session, the caller shows an error
    } finally {
      _refreshing = null;
      c.complete(out);
    }
    return out;
  }

  Future<void> _expire() async {
    await _tokens.clear();
    onSessionExpired?.call();
  }
}

/// How an attempt to renew the session ended.
enum _Refresh { renewed, rejected, unavailable }
