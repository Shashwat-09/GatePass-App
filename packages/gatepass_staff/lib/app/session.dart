import 'dart:async';

import 'package:get/get.dart';

import '../data/models.dart';
import '../data/vendor_api.dart';
import '../gate/gate_store.dart';
import '../push/push_coordinator.dart';
import '../push/push_service.dart';
import 'shell.dart';

/// The signed-in account plus the services every screen uses.
class Session extends GetxController {
  /// [pushService]: Firebase in a build with its config (`PushService.firebaseOrNoop`);
  /// left out (demo mode, tests) push is off.
  Session({required this.api, required this.store, PushService? pushService})
      : push = PushCoordinator(pushService ?? NoopPushService(), api);
  final VendorApi api;
  final GateStore store;
  final me = Rxn<Me>();

  /// Push notifications for whoever is signed in.
  final PushCoordinator push;

  static Session get to => Get.find<Session>();

  /// Opened from the copies on the phone (no signal at launch).
  final offline = false.obs;

  Me? _last;

  @override
  void onInit() {
    super.onInit();
    // Signed in (code entered, or opened from the saved session) with access
    // to this app: register for push and ask for notification permission.
    ever<Me?>(me, (m) {
      if (m != null && m.id.isNotEmpty && StaffShell.hasAccess(m)) unawaited(push.onSignedIn(m.id));
    });
  }

  /// The account for screens that only exist while signed in. Unlike
  /// `me.value!` it never throws: signing out (or the session ending) clears
  /// [me] while those screens are still on their way out, and they must be
  /// able to finish their last frame.
  Me get user {
    final m = me.value;
    if (m != null) return _last = m;
    return _last ?? const Me(id: '', name: '', phone: '', role: Role.customer);
  }

  /// Ends the session on this phone. Call after leaving the signed-in screens
  /// when you can; [user] keeps them safe either way.
  Future<void> signOut() async {
    _last = me.value ?? _last;
    await push.onSignedOut(); // needs the session, so before logging out
    await api.logout();
    me.value = null;
    await store.save('me', null);
    await store.save('events', null);
  }

  /// The server ended the session (the refresh was refused).
  void expire() {
    _last = me.value ?? _last;
    push.onExpired();
    me.value = null;
  }
}
