import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show TextButton;
import 'package:gatepass_ui/theme.dart';
import 'package:gatepass_ui/widgets.dart';
import 'package:get/get.dart';

import '../../app/offline.dart';
import '../../app/session.dart';
import '../../app/shell.dart';
import '../../data/models.dart';
import 'login_screen.dart';
import 'no_access_screen.dart';

/// Restores the session (works offline: the gate must open with no signal).
///
/// With a copy of the account on the phone the app opens from it at once and
/// asks the server behind; without one it waits for the server. Only a
/// definite "not signed in" (401) leads to the sign-in screen: no signal, a
/// busy server or a phone that can't read its keystore never do.
class LaunchScreen extends StatefulWidget {
  const LaunchScreen({super.key});

  /// Asks the server who this is after opening from the saved copy, and
  /// applies the answer: new jobs, access removed, or the session really over.
  static Future<void> refreshBehind(Me opened) async {
    final s = Session.to;
    final r = await s.api.me();
    // Signed out, or someone else signed in, while the answer was on its way.
    if (s.me.value?.id != opened.id) return;
    if (r.isOk) {
      final me = await Offline.keepMe(r.data!);
      if (s.me.value?.id != opened.id) return;
      s.me.value = me;
      s.offline.value = false;
      if (!StaffShell.hasAccess(me)) Get.offAll(() => const NoAccessScreen(), transition: Transition.fadeIn);
    } else if (r.statusCode == 401) {
      s.expire();
      Get.offAll(() => const LoginScreen(), transition: Transition.fadeIn);
    } else if (r.isUnavailable) {
      s.offline.value = true;
    }
  }

  @override
  State<LaunchScreen> createState() => _LaunchScreenState();
}

class _LaunchScreenState extends State<LaunchScreen> {
  String? _error;

  @override
  void initState() {
    super.initState();
    _start();
  }

  Future<void> _start() async {
    final s = Session.to;
    if (!s.api.hasSession && !s.api.sessionUnreadable) {
      Get.offAll(() => const LoginScreen(), transition: Transition.fadeIn);
      return;
    }
    // The copy on the phone first: no waiting on the network to open the app.
    final saved = await Offline.savedMe();
    if (!mounted) return;
    if (saved != null && StaffShell.hasAccess(saved)) {
      s.me.value = saved;
      s.offline.value = false;
      Get.offAll(() => StaffShell.home(), transition: Transition.fadeIn);
      unawaited(LaunchScreen.refreshBehind(saved));
      return;
    }
    final r = await s.api.me();
    if (!mounted) return;
    if (r.isOk) {
      final me = await Offline.keepMe(r.data!);
      if (!mounted) return;
      s.me.value = me;
      s.offline.value = false;
      Get.offAll(() => StaffShell.hasAccess(me) ? StaffShell.home() : const NoAccessScreen(), transition: Transition.fadeIn);
    } else if (r.statusCode == 401) {
      Get.offAll(() => const LoginScreen(), transition: Transition.fadeIn);
    } else {
      // No signal (or the server is struggling) and nothing saved to open
      // from: say so and offer to try again. Never sign anyone out for this.
      setState(() => _error = r.error);
    }
  }

  @override
  Widget build(BuildContext context) => GlassScaffold(
        body: _error == null
            ? Center(
                child: Column(mainAxisSize: MainAxisSize.min, children: [
                  Icon(StaffShell.icon, size: 56, color: context.colors.tint),
                  const SizedBox(height: AppSpacing.md),
                  const CupertinoActivityIndicator(),
                ]),
              )
            : Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                StateView.error(_error!, onRetry: () {
                  setState(() => _error = null);
                  _start();
                }),
                // The keystore can stay unreadable (a restored phone): let them sign in afresh.
                if (Session.to.api.sessionUnreadable)
                  TextButton(
                    key: const Key('sign-in-again'),
                    onPressed: () => Get.offAll(() => const LoginScreen(), transition: Transition.fadeIn),
                    child: const Text('Sign In Again'),
                  ),
              ]),
      );
}
