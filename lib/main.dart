import 'dart:async';

import 'package:flutter/material.dart';
import 'package:get/get.dart';
import 'package:gatepass_ui/gatepass_ui.dart' show Delight;

import 'app/app.dart';
import 'app/routes.dart';
import 'core/constants.dart';
import 'core/di.dart';
import 'data/repositories/auth_repository.dart';
import 'services/analytics/analytics.dart';
import 'services/deep_links.dart';
import 'services/network/api_service.dart';
import 'services/storage/local_storage.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  AppConfig.assertReleaseConfig();
  try {
    await setupLocator();
  } catch (e, st) {
    // The phone's secure storage or local database failed to open. Without
    // this the launch picture would stay up forever; say so and offer a retry.
    debugPrint('Start-up failed: $e');
    debugPrintStack(stackTrace: st);
    await sl.reset();
    runApp(const _StartFailed(onRetry: main));
    return;
  }

  // 401 that can't be refreshed → clear the session and go to login (TRD §2.10).
  sl<ApiService>().onSessionExpired = () async {
    await sl<AuthRepository>().clearLocalSession();
    sl<Analytics>().setUserId(null);
    if (Get.currentRoute != Routes.login) {
      Get.offAllNamed(Routes.login);
      Get.snackbar('Signed out', 'Your session expired. Please log in again.', snackPosition: SnackPosition.BOTTOM);
    }
  };

  // Sounds and vibration (Account › Sounds & Vibration).
  final prefs = sl<LocalStorage>();
  Delight.sounds = prefs.getBool(StorageKeys.sounds, fallback: true);
  Delight.haptics = prefs.getBool(StorageKeys.haptics, fallback: true);
  unawaited(Delight.warmUp());

  sl<Analytics>().appOpen();
  runApp(const GatePassApp());
  unawaited(DeepLinks.init());
}

/// Shown only when the app could not open its own storage at launch.
class _StartFailed extends StatelessWidget {
  const _StartFailed({required this.onRetry});
  final Future<void> Function() onRetry;

  @override
  Widget build(BuildContext context) => MaterialApp(
        debugShowCheckedModeBanner: false,
        home: Scaffold(
          backgroundColor: const Color(0xFFF2F2F7),
          body: Center(
            child: Padding(
              padding: const EdgeInsets.all(32),
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                const Text('GatePass couldn’t start', textAlign: TextAlign.center, style: TextStyle(fontSize: 20, fontWeight: FontWeight.w700)),
                const SizedBox(height: 8),
                const Text('Something on this phone stopped the app from opening its saved data. Try again; if it keeps happening, restart the phone.',
                    textAlign: TextAlign.center, style: TextStyle(fontSize: 15, color: Color(0xFF636366))),
                const SizedBox(height: 20),
                FilledButton(onPressed: onRetry, child: const Text('Try Again')),
              ]),
            ),
          ),
        ),
      );
}
