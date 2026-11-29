import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:get/get.dart';

import '../../app/theme.dart';
import '../../core/di.dart';
import '../../data/repositories/ticket_repository.dart';
import '../../services/deep_links.dart';
import '../../services/push/push_coordinator.dart';
import '../../widgets/motion.dart';

import '../profile/profile_screen.dart';
import '../tickets/my_tickets_screen.dart';
import 'home_screen.dart';

/// Bottom-navigation container. Route argument `{'tab': 1}` opens Tickets.
class HomeShell extends StatefulWidget {
  const HomeShell({super.key});

  static int _open = 0;

  /// The signed-in area is on screen (links and pushes may navigate inside it).
  static bool get isOpen => _open > 0;

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> with WidgetsBindingObserver {
  int? _tab;
  int get _index => _tab ?? 0;
  final _tabs = const [HomeScreen(), MyTicketsScreen(), ProfileScreen()];
  // Registered here so the tab bar can badge tickets waiting to be claimed.
  final _tickets = Get.put(MyTicketsController());

  @override
  void initState() {
    super.initState();
    HomeShell._open++;
    // Keep every upcoming ticket on the phone for entry without internet.
    WidgetsBinding.instance.addObserver(this);
    sl<TicketRepository>().syncOffline();
    unawaited(sl<PushCoordinator>().onSignedIn());
    WidgetsBinding.instance.addPostFrameCallback((_) => DeepLinks.consumePending());
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_tab != null) return;
    // This route's own arguments: `Get.arguments` is the newest route's, which is
    // already another screen when a ticket is pushed on top in the same breath.
    final route = ModalRoute.of(context);
    final arg = route != null ? route.settings.arguments : Get.arguments;
    _tab = arg is Map && arg['tab'] is int ? (arg['tab'] as int).clamp(0, _tabs.length - 1) : 0;
    // After the frame: refreshing during build would mark live Obx widgets dirty mid-build
    // (e.g. a push tap that opens the Tickets tab via offAllNamed). A refresh
    // already under way (the controller's own first load) is shared, not repeated.
    if (_index == 1) WidgetsBinding.instance.addPostFrameCallback((_) => _tickets.refreshAll());
  }

  @override
  void dispose() {
    HomeShell._open--;
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  /// Back in the app: refresh the tickets saved on the phone (new purchases,
  /// shares, changed QRs), so nobody has to download anything by hand.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) return;
    final repo = sl<TicketRepository>();
    final saved = repo.cacheSavedAt;
    if (saved == null || DateTime.now().difference(saved) > const Duration(minutes: 5)) unawaited(repo.syncOffline());
  }

  @override
  Widget build(BuildContext context) {
    // Tickets waiting to be claimed show as a badge on the Tickets tab.
    final waiting = _tickets.waiting;
    Widget bar(int badge) => GlassTabBar(
          index: _index,
          onTap: (i) => setState(() => _tab = i),
          items: [
            const GlassTab(icon: CupertinoIcons.house, activeIcon: CupertinoIcons.house_fill, label: 'Home'),
            GlassTab(icon: CupertinoIcons.ticket, activeIcon: CupertinoIcons.ticket_fill, label: 'Tickets', badge: badge),
            const GlassTab(icon: CupertinoIcons.person, activeIcon: CupertinoIcons.person_fill, label: 'Profile'),
          ],
        );
    return GlassScaffold(
      extendBody: true,
      body: FadeIndexedStack(index: _index, children: _tabs),
      bottomNavigationBar: Obx(() => bar(waiting.value)),
    );
  }
}
