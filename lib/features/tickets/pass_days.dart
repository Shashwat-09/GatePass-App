import 'package:flutter/material.dart';
import 'package:intl/intl.dart';

import '../../app/theme.dart';
import '../../data/models/models.dart';
import '../../widgets/common.dart';

/// A season pass is one ticket per day, each with its own QR (docs/09 #24).
/// In lists its days fold into one entry; opened, you swipe between the days
/// and can send any single day to someone else.

/// Tickets as they are listed: the days of one season pass become one group
/// (in day order), every other ticket is a group of one. Order is kept.
List<List<TicketModel>> groupPassDays(List<TicketModel> items) {
  final out = <List<TicketModel>>[];
  final passes = <String, List<TicketModel>>{};
  for (final t in items) {
    if (!t.isPassDay) {
      out.add([t]);
      continue;
    }
    final days = passes[t.passKey];
    if (days == null) {
      out.add(passes[t.passKey] = [t]);
    } else {
      days.add(t);
    }
  }
  for (final g in out) {
    if (g.length > 1) g.sort((a, b) => a.validFrom!.compareTo(b.validFrom!));
  }
  return out;
}

String _day(DateTime d) => DateFormat('yyyy-MM-dd').format(d);

/// The day a pass opens on: today's if it has one, else the next day still to
/// come, else the last day.
int passDayToOpen(List<TicketModel> days, {DateTime? now}) {
  final today = _day(now ?? DateTime.now());
  final i = days.indexWhere((t) => (t.validFrom ?? '').compareTo(today) >= 0);
  return i < 0 ? days.length - 1 : i;
}

/// "Sat 14 Oct" for a pass day.
String passDayLabel(TicketModel t) {
  final d = t.passDate;
  return d == null ? (t.validFrom ?? '') : DateFormat('EEE d MMM').format(d);
}

/// "12 – 20 Oct" (or "28 Sep – 6 Oct") for a whole pass.
String passRangeLabel(List<TicketModel> days) {
  final a = days.first.passDate, b = days.last.passDate;
  if (a == null || b == null) return '${days.first.validFrom} – ${days.last.validFrom}';
  final sameMonth = a.year == b.year && a.month == b.month;
  return '${DateFormat(sameMonth ? 'd' : 'd MMM').format(a)} – ${DateFormat('d MMM').format(b)}';
}

/// The row of days at the top of an open pass: tap one to show its QR.
class PassDayStrip extends StatefulWidget {
  const PassDayStrip({super.key, required this.days, required this.index, required this.onSelect});
  final List<TicketModel> days;
  final int index;
  final ValueChanged<int> onSelect;
  @override
  State<PassDayStrip> createState() => _PassDayStripState();
}

class _PassDayStripState extends State<PassDayStrip> {
  late List<GlobalKey> _keys = [for (final _ in widget.days) GlobalKey()];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _reveal(animate: false));
  }

  @override
  void didUpdateWidget(PassDayStrip old) {
    super.didUpdateWidget(old);
    if (old.days.length != widget.days.length) _keys = [for (final _ in widget.days) GlobalKey()];
    if (old.index != widget.index || old.days.length != widget.days.length) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _reveal());
    }
  }

  /// Keeps the chosen day in view as the person swipes through the QRs.
  void _reveal({bool animate = true}) {
    if (!mounted || widget.index >= _keys.length) return;
    final ctx = _keys[widget.index].currentContext;
    if (ctx == null) return;
    final still = MediaQuery.disableAnimationsOf(context);
    Scrollable.ensureVisible(ctx, alignment: 0.5, duration: animate && !still ? const Duration(milliseconds: 260) : Duration.zero, curve: Curves.easeOutCubic);
  }

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    final today = _day(DateTime.now());
    return SizedBox(
      height: 62,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        itemCount: widget.days.length,
        separatorBuilder: (_, __) => const SizedBox(width: 8),
        itemBuilder: (context, i) {
          final t = widget.days[i];
          final on = i == widget.index;
          final used = t.entryTotal > 0 && t.entryUsed >= t.entryTotal;
          final d = t.passDate;
          final fg = on ? Colors.white : (used ? c.tertiaryLabel : c.label);
          return Semantics(
            key: _keys[i],
            button: true,
            selected: on,
            label: '${t.seatLabel ?? 'Day ${i + 1}'}, ${passDayLabel(t)}${used ? ', used' : ''}',
            excludeSemantics: true,
            child: PressScale(
              scale: 0.94,
              child: GestureDetector(
                key: Key('pass-day-$i'),
                behavior: HitTestBehavior.opaque,
                onTap: () {
                  if (!on) Delight.tap();
                  widget.onSelect(i);
                },
                child: AnimatedContainer(
                  duration: MediaQuery.disableAnimationsOf(context) ? Duration.zero : const Duration(milliseconds: 220),
                  curve: Curves.easeOutCubic,
                  width: 66,
                  decoration: BoxDecoration(
                    color: on ? c.tintFill : c.cell,
                    borderRadius: BorderRadius.circular(18),
                    border: Border.all(color: !on && t.validFrom == today ? c.tint : Colors.transparent, width: 1.5),
                  ),
                  child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                    Text(d == null ? 'DAY' : DateFormat('EEE').format(d).toUpperCase(),
                        style: context.text.labelSmall!.copyWith(color: fg.withValues(alpha: on ? 0.85 : 0.7), fontWeight: FontWeight.w700, letterSpacing: 0.6)),
                    const SizedBox(height: 1),
                    Row(mainAxisSize: MainAxisSize.min, children: [
                      Text(d == null ? '${i + 1}' : '${d.day}', style: context.serif(20, color: fg, height: 1.1)),
                      if (used) ...[const SizedBox(width: 3), Icon(Icons.check_rounded, size: 14, color: fg)],
                    ]),
                  ]),
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}
