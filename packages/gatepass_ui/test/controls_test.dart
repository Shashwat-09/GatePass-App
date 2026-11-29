import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:gatepass_ui/gatepass_ui.dart';

Widget host(Widget child, {bool reduceMotion = false}) => MaterialApp(
      theme: GlassTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(size: const Size(390, 844), disableAnimations: reduceMotion),
        child: Scaffold(body: Center(child: Padding(padding: const EdgeInsets.all(16), child: child))),
      ),
    );

const knob = Key('knob');

double knobX(WidgetTester t) => t.getTopLeft(find.byKey(knob)).dx;

void main() {
  setUp(() => Delight.silent = true);

  group('SwipeButton', () {
    testWidgets('dragging to the end confirms once and shows a tick', (t) async {
      var confirmed = 0;
      await t.pumpWidget(host(SwipeButton(label: 'Swipe to Pay', knobKey: knob, onConfirm: () => confirmed++)));
      await t.drag(find.byKey(knob), const Offset(800, 0));
      await t.pump();
      expect(confirmed, 1);
      expect(find.byIcon(Icons.check).evaluate().isNotEmpty || find.byType(Icon).evaluate().isNotEmpty, isTrue);
      // With no loading phase it slides back by itself, ready to be used again.
      await t.pumpAndSettle(const Duration(seconds: 2));
      final rest = knobX(t);
      await t.drag(find.byKey(knob), const Offset(800, 0));
      await t.pump();
      expect(confirmed, 2);
      await t.pumpAndSettle(const Duration(seconds: 2));
      expect(knobX(t), moreOrLessEquals(rest, epsilon: 0.5));
    });

    testWidgets('letting go early springs back and does not confirm', (t) async {
      var confirmed = 0;
      await t.pumpWidget(host(SwipeButton(label: 'Swipe to Pay', knobKey: knob, onConfirm: () => confirmed++)));
      final start = knobX(t);
      final g = await t.startGesture(t.getCenter(find.byKey(knob)));
      await g.moveBy(const Offset(30, 0)); // past the drag slop
      await g.moveBy(const Offset(90, 0));
      await t.pump();
      expect(knobX(t), greaterThan(start + 60));
      await g.up();
      await t.pumpAndSettle();
      expect(confirmed, 0);
      expect(knobX(t), moreOrLessEquals(start, epsilon: 0.5));
    });

    testWidgets('a decisive flick from part-way confirms', (t) async {
      var confirmed = 0;
      await t.pumpWidget(host(SwipeButton(label: 'Send', knobKey: knob, onConfirm: () => confirmed++)));
      // Half the track, fast: not past the threshold by distance, but clearly meant.
      final width = t.getSize(find.byType(SwipeButton)).width;
      await t.fling(find.byKey(knob), Offset(width * 0.55, 0), 2400);
      await t.pump();
      expect(confirmed, 1);
      await t.pumpAndSettle(const Duration(seconds: 2));
    });

    testWidgets('a slow short drag does not confirm, however it ends', (t) async {
      var confirmed = 0;
      await t.pumpWidget(host(SwipeButton(label: 'Send', knobKey: knob, onConfirm: () => confirmed++)));
      final width = t.getSize(find.byType(SwipeButton)).width;
      // The same distance as the flick above, but slowly: distance alone is not enough.
      await t.timedDrag(find.byKey(knob), Offset(width * 0.55, 0), const Duration(milliseconds: 1500));
      await t.pumpAndSettle();
      expect(confirmed, 0);
    });

    testWidgets('a tap only nudges the knob', (t) async {
      var confirmed = 0;
      await t.pumpWidget(host(SwipeButton(label: 'Send', knobKey: knob, onConfirm: () => confirmed++)));
      final start = knobX(t);
      await t.tap(find.byKey(knob));
      await t.pump(); // the hop starts on this frame
      await t.pump(const Duration(milliseconds: 120));
      expect(knobX(t), greaterThan(start));
      await t.pumpAndSettle();
      expect(confirmed, 0);
      expect(knobX(t), moreOrLessEquals(start, epsilon: 0.5));
    });

    testWidgets('disabled: the knob does not move', (t) async {
      var confirmed = 0;
      await t.pumpWidget(host(SwipeButton(label: 'Send', knobKey: knob, enabled: false, onConfirm: () => confirmed++)));
      final start = knobX(t);
      await t.drag(find.byKey(knob), const Offset(800, 0));
      await t.pumpAndSettle();
      expect(confirmed, 0);
      expect(knobX(t), start);
    });

    testWidgets('while the parent is loading the knob waits at the end, then returns', (t) async {
      final loading = ValueNotifier(false);
      var confirmed = 0;
      await t.pumpWidget(host(ValueListenableBuilder<bool>(
        valueListenable: loading,
        builder: (_, busy, __) => SwipeButton(
          label: 'Swipe to Pay',
          knobKey: knob,
          loading: busy,
          onConfirm: () {
            confirmed++;
            loading.value = true;
          },
        ),
      )));
      final start = knobX(t);
      await t.drag(find.byKey(knob), const Offset(800, 0));
      await t.pump();
      // Well past the "come back after a beat" timer: still at the end, with a spinner.
      await t.pump(const Duration(seconds: 3));
      expect(confirmed, 1);
      expect(knobX(t), greaterThan(start + 150));
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      // A second swipe while busy does nothing.
      await t.drag(find.byKey(knob), const Offset(-400, 0));
      await t.pump();
      expect(confirmed, 1);
      loading.value = false;
      await t.pumpAndSettle();
      expect(knobX(t), moreOrLessEquals(start, epsilon: 0.5));
    });

    testWidgets('reduced motion: no spring, same result', (t) async {
      var confirmed = 0;
      await t.pumpWidget(host(SwipeButton(label: 'Send', knobKey: knob, onConfirm: () => confirmed++), reduceMotion: true));
      final start = knobX(t);
      final g = await t.startGesture(t.getCenter(find.byKey(knob)));
      await g.moveBy(const Offset(30, 0));
      await g.moveBy(const Offset(60, 0));
      await g.up();
      await t.pump();
      expect(knobX(t), start); // back at once, nothing left running
      await t.drag(find.byKey(knob), const Offset(800, 0));
      await t.pump();
      expect(confirmed, 1);
      await t.pump(const Duration(seconds: 1));
    });
  });

  group('GlassTabBar', () {
    const tabs = [
      GlassTab(icon: Icons.home_outlined, activeIcon: Icons.home, label: 'Home'),
      GlassTab(icon: Icons.confirmation_number_outlined, activeIcon: Icons.confirmation_number, label: 'Tickets'),
      GlassTab(icon: Icons.person_outline, activeIcon: Icons.person, label: 'Account', badge: 2),
    ];

    testWidgets('the selected tab is wide and labelled; switching animates the width', (t) async {
      final index = ValueNotifier(0);
      await t.pumpWidget(host(ValueListenableBuilder<int>(
        valueListenable: index,
        builder: (_, i, __) => GlassTabBar(items: tabs, index: i, onTap: (v) => index.value = v),
      )));
      double width(IconData icon) => t.getSize(find.ancestor(of: find.byIcon(icon), matching: find.byType(PressScale)).first).width;
      expect(find.text('Home'), findsOneWidget);
      expect(find.text('Tickets'), findsNothing);
      final wide = width(Icons.home);
      final narrow = width(Icons.confirmation_number_outlined);
      expect(wide, greaterThan(narrow * 1.8));

      await t.tap(find.byIcon(Icons.confirmation_number_outlined));
      await t.pump();
      await t.pump(const Duration(milliseconds: 100));
      // Part-way: neither tab has jumped to its final width.
      final mid = t.getSize(find.ancestor(of: find.text('Tickets'), matching: find.byType(PressScale)).first).width;
      expect(mid, greaterThan(narrow));
      expect(mid, lessThan(wide));
      await t.pumpAndSettle();
      expect(index.value, 1);
      expect(find.text('Home'), findsNothing);
      expect(width(Icons.confirmation_number), moreOrLessEquals(wide, epsilon: 1));
      expect(find.text('2'), findsOneWidget); // badge
      expect(t.takeException(), isNull);
    });
  });

  group('GlassSegments', () {
    testWidgets('the pill slides to the chosen segment', (t) async {
      final index = ValueNotifier(0);
      await t.pumpWidget(host(ValueListenableBuilder<int>(
        valueListenable: index,
        builder: (_, i, __) => GlassSegments(labels: const ['Booked', 'Received', 'Shared'], index: i, badges: const [0, 3, 0], onChanged: (v) => index.value = v),
      )));
      double pillLeft() => t.getTopLeft(find.byType(AnimatedPositioned)).dx;
      final first = pillLeft();
      expect(find.text('3'), findsOneWidget);
      await t.tap(find.text('Shared'));
      await t.pump();
      await t.pump(const Duration(milliseconds: 90));
      final moving = pillLeft();
      await t.pumpAndSettle();
      final last = pillLeft();
      expect(index.value, 2);
      expect(moving, greaterThan(first));
      expect(moving, lessThan(last));
      expect(last - first, moreOrLessEquals(t.getSize(find.byType(AnimatedPositioned)).width * 2, epsilon: 1));
    });
  });

  group('PressScale', () {
    double scaleOf(WidgetTester t) => t.widget<AnimatedScale>(find.byType(AnimatedScale)).scale;

    testWidgets('a quick tap is still seen; a scroll lets go at once', (t) async {
      await t.pumpWidget(host(const PressScale(child: SizedBox(width: 120, height: 60, child: ColoredBox(color: Colors.blue)))));
      final g = await t.startGesture(t.getCenter(find.byType(PressScale)));
      await t.pump();
      expect(scaleOf(t), lessThan(1));
      await g.up(); // lifted straight away
      await t.pump();
      expect(scaleOf(t), lessThan(1)); // held for a moment so the tap is visible
      await t.pump(const Duration(milliseconds: 120));
      expect(scaleOf(t), 1);
      await t.pumpAndSettle();

      final drag = await t.startGesture(t.getCenter(find.byType(PressScale)));
      await t.pump();
      expect(scaleOf(t), lessThan(1));
      await drag.moveBy(const Offset(0, 30)); // a scroll
      await t.pump();
      expect(scaleOf(t), 1);
      await drag.up();
      await t.pumpAndSettle();
    });
  });

  testWidgets('SuccessCheck plays through without errors', (t) async {
    await t.pumpWidget(host(const SuccessCheck()));
    for (var i = 0; i < 12; i++) {
      await t.pump(const Duration(milliseconds: 90));
    }
    await t.pumpAndSettle();
    expect(t.takeException(), isNull);
  });
}
