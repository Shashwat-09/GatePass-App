import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:get/get.dart';

import '../data/vendor_api.dart';
import '../features/notifications/notifications_screen.dart';
import 'push_service.dart';

/// Ties push to the session (owned by `Session`): after sign-in it asks for
/// notification permission and registers this install's token (and again
/// whenever the token rotates); a tapped notification opens the inbox; a push
/// that arrives while the app is open shows a banner and refreshes the inbox;
/// before sign-out the token is removed so the next person on this phone
/// doesn't get these pushes.
class PushCoordinator {
  PushCoordinator(this._push, this._api);
  final PushService _push;
  final VendorApi _api;
  final _subs = <StreamSubscription<dynamic>>[];
  final _inbox = ValueNotifier<int>(0);

  String? _userId;
  String? _token;
  bool _registered = false;
  Future<void>? _signingIn;

  /// Ticks when a push arrives or is tapped: the open inbox (or a bell with an
  /// unread count) reloads.
  ValueListenable<int> get inboxChanged => _inbox;

  /// The signed-in person with access to this app. Safe to call again for the
  /// same person (a fresher copy of the account): it only retries a
  /// registration that hasn't gone through yet.
  Future<void> onSignedIn(String userId) {
    if (_userId == userId && (_registered || _signingIn != null)) return _signingIn ?? Future.value();
    _userId = userId;
    _registered = false;
    return _signingIn = _signIn(userId).whenComplete(() => _signingIn = null);
  }

  Future<void> _signIn(String userId) async {
    if (_subs.isEmpty) {
      _subs
        ..add(_push.taps.listen((_) => openInbox()))
        ..add(_push.foreground.listen(_showInApp))
        ..add(_push.tokenRefresh.listen(_register));
    }
    // The permission prompt comes here, after sign-in, never on the first screen.
    await _push.start();
    final t = await _push.token();
    if (t != null && _userId == userId) await _register(t);
  }

  Future<void> _register(String token) async {
    final user = _userId;
    if (user == null) return; // signed out meanwhile
    _token = token;
    final r = await _api.registerDevice(token, defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android');
    if (_userId == user && _token == token) _registered = r.isOk;
  }

  /// Before signing out (it needs the session), so the next person on this
  /// phone doesn't get these pushes.
  Future<void> onSignedOut() async {
    final t = _token ?? await _push.token();
    _stop();
    if (t != null) await _api.unregisterDevice(t);
  }

  /// The server ended the session: nothing can be removed any more (the next
  /// sign-in on this phone moves the token to that account), just stop.
  void onExpired() => _stop();

  void _stop() {
    for (final s in _subs) {
      s.cancel();
    }
    _subs.clear();
    _userId = null;
    _token = null;
    _registered = false;
  }

  /// Shows this app's inbox (the screen every staff notification leads to).
  void openInbox() {
    if (_userId == null) return;
    _inbox.value++;
    // Already on screen: it reloads (GetX doesn't push the same route twice).
    Get.to(() => const NotificationsScreen(), routeName: NotificationsScreen.routeName);
  }

  void _showInApp(PushMessageData m) {
    if (_userId == null) return;
    _inbox.value++;
    final ctx = Get.context;
    if (ctx == null || (m.title == null && m.body == null)) return;
    ScaffoldMessenger.maybeOf(ctx)?.showSnackBar(SnackBar(
      content: Text([m.title, m.body].whereType<String>().join('\n')),
      action: SnackBarAction(label: 'View', onPressed: openInbox),
    ));
  }
}
