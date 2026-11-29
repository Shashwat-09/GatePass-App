import 'package:flutter/foundation.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:get/get.dart';

import '../../app/routes.dart';
import '../../app/theme.dart';
import '../../core/di.dart';
import '../../core/constants.dart';
import '../../data/repositories/auth_repository.dart';
import '../../data/models/models.dart';
import '../../data/repositories/event_repository.dart';
import '../../services/network/api_service.dart';
import '../../utils/links.dart';
import '../config/update_screen.dart';
import '../../services/storage/local_storage.dart';

class SplashScreen extends StatefulWidget {
  const SplashScreen({super.key});
  @override
  State<SplashScreen> createState() => _SplashScreenState();
}

class _SplashScreenState extends State<SplashScreen> {
  /// No connection at launch: open straight on Tickets (saved on the phone).
  bool _offline = false;

  @override
  void initState() {
    super.initState();
    _decide();
  }

  /// Server app config: maintenance → blocking screen, force update → blocking
  /// screen, optional update → dismissible prompt. Never blocks if the check fails.
  /// One live city (launch: Ahmedabad): use it, no picker and no location prompt.
  /// Several: the picker (with "Use my current location") comes back.
  Future<void> _applyCities(AppConfigInfo c) async {
    final storage = sl<LocalStorage>();
    final single = c.singleCity;
    await storage.setBool(StorageKeys.singleCity, single != null);
    if (single == null) return;
    final current = storage.getJson(StorageKeys.city);
    if (current == null || current['id'] != single.id) await storage.setJson(StorageKeys.city, single.toJson());
  }

  Future<bool> _checkAppConfig() async {
    final api = sl<ApiService>();
    final platform = defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android';
    final r = await sl<EventRepository>().appConfig(platform, api.appVersion).timeout(
          const Duration(seconds: 4),
          onTimeout: () => const ApiResult.fail('timeout'),
        );
    _offline = !r.isOk && r.statusCode == 0;
    final c = r.data;
    if (c == null || !mounted) return true;
    await _applyCities(c);
    if (c.maintenance) {
      Get.offAll(() => UpdateScreen(title: 'We’ll be right back', message: c.maintenanceMessage, onRetry: () => Get.offAllNamed(Routes.splash)));
      return false;
    }
    if (c.update == 'force') {
      Get.offAll(() => UpdateScreen(title: 'Update required', message: c.message, storeUrl: c.storeUrl));
      return false;
    }
    if (c.update == 'optional') {
      await Get.dialog(AlertDialog(
        title: const Text('App update is available'),
        content: Text('Version ${c.latestVersion} is out with improvements and fixes.'),
        actions: [
          TextButton(onPressed: () => Get.back(), child: const Text('Later')),
          FilledButton(onPressed: () => openLink(c.storeUrl).then((_) => Get.back()), child: const Text('Update')),
        ],
      ));
    }
    return true;
  }

  Future<void> _decide() async {
    // No fixed wait: the splash stays only as long as the check takes.
    if (!await _checkAppConfig() || !mounted) return;
    final auth = sl<AuthRepository>();
    final storage = sl<LocalStorage>();
    if (!auth.isLoggedIn) {
      Get.offAllNamed(storage.getBool(StorageKeys.onboardingDone) ? Routes.login : Routes.intro);
      return;
    }
    final u = auth.currentUser;
    if (u == null || (u.name ?? '').trim().isEmpty || !u.acceptedTerms) {
      Get.offAllNamed(Routes.profileSetup);
    } else if (storage.getJson(StorageKeys.city) == null) {
      Get.offAllNamed(Routes.city);
    } else {
      // Offline (at the venue, weak signal): the tickets saved on the phone, QR and all.
      Get.offAllNamed(Routes.home, arguments: _offline ? {'tab': 1} : null);
    }
  }

  @override
  Widget build(BuildContext context) {
    return GlassScaffold(
      backgroundColor: context.colors.tint,
      body: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(CupertinoIcons.ticket_fill, color: Colors.white, size: 72),
            const SizedBox(height: 16),
            Text(AppConfig.appName,
                style: context.text.headlineMedium!.copyWith(color: Colors.white, letterSpacing: 0.5)),
          ],
        ),
      ),
    );
  }
}
