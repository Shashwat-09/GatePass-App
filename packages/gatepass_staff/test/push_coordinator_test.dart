// Push in the staff apps: the token is registered after sign-in and on every
// rotation, removed before sign-out, and a tapped push opens the inbox.
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:gatepass_staff/app/session.dart';
import 'package:gatepass_staff/app/shell.dart';
import 'package:gatepass_staff/core/api_client.dart';
import 'package:gatepass_staff/data/demo_api.dart';
import 'package:gatepass_staff/data/models.dart';
import 'package:gatepass_staff/features/notifications/notifications_screen.dart';
import 'package:gatepass_staff/gate/gate_store.dart';
import 'package:gatepass_staff/push/push_service.dart';
import 'package:gatepass_ui/theme.dart';
import 'package:get/get.dart';

class FakePush implements PushService {
  final tapsC = StreamController<Map<String, dynamic>>.broadcast();
  final fgC = StreamController<PushMessageData>.broadcast();
  final refreshC = StreamController<String>.broadcast();
  String? current = 'fcm-token-1234567890-abcdefghij';
  int started = 0;

  /// The notification that opened the app (delivered once listening starts).
  Map<String, dynamic>? openedBy;

  @override
  Future<void> start() async {
    started++;
    final o = openedBy;
    if (o != null) scheduleMicrotask(() => tapsC.add(o));
  }

  @override
  Future<String?> token() async => current;
  @override
  Stream<String> get tokenRefresh => refreshC.stream;
  @override
  Stream<Map<String, dynamic>> get taps => tapsC.stream;
  @override
  Stream<PushMessageData> get foreground => fgC.stream;
}

/// The demo backend, recording what push asks of the server.
class PushApi extends DemoVendorApi {
  PushApi() : super(latency: Duration.zero);
  final calls = <(String, String, String?)>[]; // (method, token, platform)
  bool failRegister = false;
  int inboxLoads = 0;

  @override
  Future<ApiResult<void>> registerDevice(String token, String platform, {String? deviceId}) async {
    calls.add(('POST', token, platform));
    return failRegister ? const ApiResult.fail('No internet connection.') : const ApiResult.ok(null);
  }

  @override
  Future<ApiResult<void>> unregisterDevice(String token) async {
    calls.add(('DELETE', token, null));
    return const ApiResult.ok(null);
  }

  @override
  Future<void> logout() async {
    calls.add(('LOGOUT', '', null));
    await super.logout();
  }

  @override
  Future<ApiResult<Paged<StaffNotification>>> notifications({int page = 1}) {
    inboxLoads++;
    return super.notifications(page: page);
  }
}

const organiser = Me(id: 'u-org', name: 'Asha Events', phone: '9000000071', role: Role.organiser);
const customer = Me(id: 'u-cust', name: 'Ravi', phone: '9000000099', role: Role.customer);

late FakePush push;
late PushApi api;
late Session session;

Future<void> boot(WidgetTester t) async {
  Get.reset();
  StaffShell.hasAccess = (me) => me.role != Role.customer;
  push = FakePush();
  api = PushApi();
  session = Get.put(Session(api: api, store: MemoryGateStore(), pushService: push), permanent: true);
  await t.pumpWidget(GetMaterialApp(theme: GlassTheme.light(), home: const Scaffold(body: SizedBox())));
}

Future<void> signIn(WidgetTester t, [Me me = organiser]) async {
  session.me.value = me;
  await t.pumpAndSettle();
}

void main() {
  tearDown(() => StaffShell.hasAccess = (_) => true);

  testWidgets('asks for permission and registers only after sign-in', (t) async {
    await boot(t);
    expect(push.started, 0, reason: 'no permission prompt on the first screen');
    expect(api.calls, isEmpty);

    await signIn(t);
    expect(push.started, 1);
    expect(api.calls, [('POST', 'fcm-token-1234567890-abcdefghij', 'android')]);

    // A fresher copy of the same account (the launch asks the server behind): no second registration.
    session.me.value = organiser.withoutTeam();
    await t.pumpAndSettle();
    expect(api.calls, hasLength(1));
  });

  testWidgets('a rotated token is registered again', (t) async {
    await boot(t);
    await signIn(t);
    push.refreshC.add('fcm-token-rotated-0000000000');
    await t.pump();
    expect(api.calls.last, ('POST', 'fcm-token-rotated-0000000000', 'android'));
  });

  testWidgets('signing out removes the token first, then nothing more is registered', (t) async {
    await boot(t);
    await signIn(t);
    push.refreshC.add('fcm-token-rotated-0000000000');
    await t.pump();
    await session.signOut();
    // Removed while the session still works, then logged out.
    expect(api.calls.sublist(api.calls.length - 2), [('DELETE', 'fcm-token-rotated-0000000000', null), ('LOGOUT', '', null)]);

    final before = api.calls.length;
    push.refreshC.add('fcm-token-after-sign-out-000');
    await t.pump();
    expect(api.calls, hasLength(before));

    // The next person on this phone gets the token registered to them.
    await signIn(t, const Me(id: 'u-2', name: 'Next', phone: '9000000072', role: Role.organiser));
    expect(api.calls.last.$1, 'POST');
  });

  testWidgets('tapping a push opens the inbox, also when the push opened the app', (t) async {
    await boot(t);
    push.openedBy = {'type': 'approval', 'route': 'requests'};
    await signIn(t);
    expect(find.byType(NotificationsScreen), findsOneWidget);
    expect(find.text('Inbox'), findsOneWidget);

    // Another tap while the inbox is open: it reloads, no second inbox.
    final loads = api.inboxLoads;
    push.tapsC.add({'type': 'b2b_order'});
    await t.pumpAndSettle();
    expect(find.byType(NotificationsScreen), findsOneWidget);
    expect(api.inboxLoads, greaterThan(loads));
  });

  testWidgets('a tap while the inbox is open from the bell reloads it instead of opening another', (t) async {
    await boot(t);
    await signIn(t);
    Get.to(() => const NotificationsScreen()); // as the bell does
    await t.pumpAndSettle();
    final loads = api.inboxLoads;
    push.tapsC.add({'type': 'approval'});
    await t.pumpAndSettle();
    expect(find.byType(NotificationsScreen), findsOneWidget);
    expect(api.inboxLoads, greaterThan(loads));
    Get.back();
    await t.pumpAndSettle();
    expect(find.byType(NotificationsScreen), findsNothing, reason: 'one Back leaves the inbox');
  });

  testWidgets('a push while the app is open shows a banner; View opens the inbox', (t) async {
    await boot(t);
    await signIn(t);
    push.fgC.add((title: 'Change approved', body: 'GatePass approved the new date.', data: {'type': 'event_change'}));
    await t.pump();
    await t.pump(const Duration(seconds: 1)); // stream delivers; banner starts
    await t.pump(const Duration(seconds: 1)); // banner slides in
    expect(find.text('Change approved\nGatePass approved the new date.'), findsOneWidget);
    await t.tap(find.text('View'));
    await t.pumpAndSettle();
    expect(find.byType(NotificationsScreen), findsOneWidget);

    // Another push with the inbox open reloads it.
    final loads = api.inboxLoads;
    push.fgC.add((title: 'New order', body: null, data: {'type': 'b2b_order'}));
    await t.pumpAndSettle();
    expect(api.inboxLoads, greaterThan(loads));
  });

  testWidgets('no push for an account without access to this app', (t) async {
    await boot(t);
    await signIn(t, customer);
    expect(push.started, 0);
    expect(api.calls, isEmpty);
    push.tapsC.add({'type': 'approval'});
    await t.pumpAndSettle();
    expect(find.byType(NotificationsScreen), findsNothing);
  });

  testWidgets('a registration that failed is tried again the next time the account loads', (t) async {
    await boot(t);
    api.failRegister = true;
    await signIn(t);
    expect(api.calls, hasLength(1));
    api.failRegister = false;
    session.me.value = organiser.withoutTeam();
    await t.pumpAndSettle();
    expect(api.calls, hasLength(2));
  });

  testWidgets('when the server ends the session push stops without calling it', (t) async {
    await boot(t);
    await signIn(t);
    session.expire();
    expect(api.calls.where((c) => c.$1 == 'DELETE'), isEmpty);
    push.tapsC.add({'type': 'approval'});
    push.refreshC.add('fcm-token-after-expiry-00000');
    await t.pumpAndSettle();
    expect(find.byType(NotificationsScreen), findsNothing);
    expect(api.calls, hasLength(1));
  });
}
