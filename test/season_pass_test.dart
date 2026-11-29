// A season pass is one QR per day (docs/09 #24): one card in the list, swipe
// between the days when it is open, send any single day to someone.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:gatepass/data/models/models.dart';
import 'package:gatepass/features/tickets/my_tickets_screen.dart';
import 'package:gatepass/features/tickets/pass_days.dart';
import 'package:gatepass/features/tickets/ticket_view_screen.dart';
import 'package:get/get.dart';
import 'package:qr_flutter/qr_flutter.dart';

import 'helpers.dart';

/// Day [n] (1-based) of a 3-day Navratri pass for two people.
Map<String, dynamic> dayJson(int n, {int used = 0}) => {
      ...ticketJson('pass-d$n'),
      'eventTitle': 'Navratri Nights',
      'tierName': 'Season pass',
      'seatLabel': 'Day $n of 3',
      'passType': 'season',
      'validFrom': '2030-10-0$n',
      'validTo': '2030-10-0$n',
      'startDate': '2030-10-0${n}T14:30:00Z',
      'qrToken': 'GP2.day$n',
      'bookingCode': 'GP-PASS-0001',
      'entryUsed': used,
      'entryTotal': 2,
      'transferableUnits': 2 - used,
    };

List<TicketModel> pass() => [for (var n = 1; n <= 3; n++) TicketModel.fromJson(dayJson(n))];

/// The QR payload on screen (the ticket screen keys its QR by what it encodes).
String qrOnScreen(WidgetTester t) => (t.widget<QrImageView>(find.byType(QrImageView).last).key! as ValueKey<String>).value.substring(3);

void main() {
  late Deps d;
  setUp(() async => d = await setUpDeps());
  tearDown(Get.reset);

  test('the days of one pass fold into one entry, in day order; other tickets stay as they are', () {
    final single = TicketModel.fromJson(ticketJson('t1'));
    final days = pass();
    final other = TicketModel.fromJson({...dayJson(1), 'id': 'other-d1', 'bookingCode': 'GP-PASS-0002'});
    final groups = groupPassDays([days[2], single, days[0], other, days[1]]);
    expect(groups.map((g) => g.map((x) => x.id).toList()).toList(), [
      ['pass-d1', 'pass-d2', 'pass-d3'],
      ['t1'],
      ['other-d1'], // a different purchase is a different pass
    ]);
    // Opens on today's day, else the next one to come, else the last.
    expect(passDayToOpen(days, now: DateTime(2030, 10, 2, 9)), 1);
    expect(passDayToOpen(days, now: DateTime(2030, 9, 1)), 0);
    expect(passDayToOpen(days, now: DateTime(2031, 1, 1)), 2);
    expect(passRangeLabel(days), '1 – 3 Oct');
  });

  testWidgets('My Tickets shows one card for the whole pass', (t) async {
    d.backend.on('GET', 'api/ticket/my-tickets', (req) async {
      final booked = req.url.queryParameters['source'] != 'received';
      return FakeBackend.ok({'items': booked ? [dayJson(1), dayJson(2), dayJson(3), ticketJson('t9')] : [], 'page': 1, 'limit': 20, 'total': booked ? 4 : 0});
    });
    d.backend.json('GET', 'api/ticket/transfers', {'items': [], 'page': 1, 'limit': 20, 'total': 0});
    t.view.physicalSize = const Size(1080, 2400);
    t.view.devicePixelRatio = 3;
    addTearDown(t.view.reset);
    await t.pumpWidget(app(const MyTicketsScreen()));
    await t.pumpAndSettle();
    expect(find.text('Navratri Nights'), findsOneWidget); // three day tickets, one card
    expect(find.text('1 – 3 Oct'), findsOneWidget);
    expect(find.textContaining('3 days'), findsOneWidget);
    expect(find.text('Neon Nights'), findsOneWidget); // the ordinary ticket is still its own card

    await t.tap(find.text('Navratri Nights'));
    await t.pumpAndSettle();
    expect(find.text('Season Pass'), findsOneWidget);
    expect(find.byType(PassDayStrip), findsOneWidget);
  });

  testWidgets('open pass: each day has its own QR; tap a day or swipe the ticket to change it', (t) async {
    t.view.physicalSize = const Size(1080, 2400);
    t.view.devicePixelRatio = 3;
    addTearDown(t.view.reset);
    final days = pass();
    await t.pumpWidget(app(TicketViewScreen(ticket: days[0], days: days)));
    await t.pumpAndSettle();
    expect(qrOnScreen(t), 'GP2.day1');
    expect(find.textContaining('DAY 1 OF 3'), findsOneWidget);

    await t.tap(find.byKey(const Key('pass-day-2')));
    await t.pumpAndSettle();
    expect(qrOnScreen(t), 'GP2.day3');
    expect(find.textContaining('DAY 3 OF 3'), findsOneWidget);

    // Swipe right: the day before. Past either end nothing happens.
    await t.fling(find.byKey(const Key('pass-swipe')), const Offset(300, 0), 1200);
    await t.pumpAndSettle();
    expect(qrOnScreen(t), 'GP2.day2');
    await t.fling(find.byKey(const Key('pass-swipe')), const Offset(300, 0), 1200);
    await t.pumpAndSettle();
    await t.fling(find.byKey(const Key('pass-swipe')), const Offset(300, 0), 1200);
    await t.pumpAndSettle();
    expect(qrOnScreen(t), 'GP2.day1');
    await t.fling(find.byKey(const Key('pass-swipe')), const Offset(-300, 0), 1200);
    await t.pumpAndSettle();
    expect(qrOnScreen(t), 'GP2.day2');
    expect(t.takeException(), isNull);
  });

  testWidgets('sending one day to a friend leaves the other days on the pass', (t) async {
    d.backend.json('POST', 'api/ticket/share', {
      'transfers': [
        {'id': 'tr1', 'direction': 'sent', 'status': 'pending', 'quantity': 2, 'eventTitle': 'Navratri Nights', 'method': 'phone', 'counterpart': 'Ravi', 'delivered': true},
      ],
      'ticket': {...dayJson(2), 'status': 'transferred', 'quantity': 0, 'transferableUnits': 0},
    });
    d.backend.json('GET', 'api/ticket/my-tickets', {'items': [], 'page': 1, 'limit': 50, 'total': 0});
    t.view.physicalSize = const Size(1080, 2400);
    t.view.devicePixelRatio = 3;
    addTearDown(t.view.reset);
    final days = pass();
    await t.pumpWidget(app(TicketViewScreen(ticket: days[1], days: days)));
    await t.pumpAndSettle();
    expect(qrOnScreen(t), 'GP2.day2');
    await swipe(t, const Key('share-knob'));
    await t.pumpAndSettle();
    await t.enterText(find.byKey(const Key('share-phone')), '9876543210');
    await t.pumpAndSettle();
    await t.tap(find.text('Send 1 Ticket'));
    await t.pumpAndSettle(const Duration(seconds: 5));
    // Still on the pass, now with two days; the request was for day 2's ticket only.
    expect(d.backend.callsTo('api/ticket/share').single.body['ticketId'], 'pass-d2');
    expect(find.byType(TicketViewScreen), findsOneWidget);
    expect(find.byKey(const Key('pass-day-2')), findsNothing);
    expect(qrOnScreen(t), isNot('GP2.day2'));
  });
}
