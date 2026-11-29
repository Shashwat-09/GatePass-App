// Leftovers of the earlier "Utsav" look that the current screens still use:
// a few printed-ink art colours and two text helpers. The Utsav theme itself
// (ivory, teal, Fraunces) is gone; every app uses GlassTheme.
import 'package:flutter/material.dart';

import 'glass.dart';
import 'theme.dart';

/// Fixed art colours for illustration only (collection cards, the seat map). They're printed-ink colours, the same in both modes.
class UtsavArt {
  static const teal = Color(0xFF0B4E56);
  static const tealDeep = Color(0xFF093A3F);
  static const tealMid = Color(0xFF1B6B74);
  static const saffron = Color(0xFFDF891C);
  static const marigold = Color(0xFFF1C36D);
  static const marigoldDeep = Color(0xFFE7AF4E);
  static const maroon = Color(0xFF792D1D);
  static const paper = Color(0xFFFDFCF7);
  static const ink = Color(0xFF1D1A15);
  /// Seat already taken (light paper), and its dark-mode twin.
  static const seatTakenLight = Color(0xFFD7CFC2);
  static const seatTakenDark = Color(0xFF3A4442);
}

/// Display-serif helper for one-off big numerals and prices (dates, totals).
extension UtsavText on BuildContext {
  /// Big numerals and titles: Inter bold, tightly set (Apple display style).
  /// [weight] and [style] are accepted for older call sites and ignored.
  TextStyle serif(double size, {Color? color, FontWeight weight = FontWeight.w600, FontStyle? style, double? height}) => TextStyle(
        fontFamily: GlassTheme.font,
        fontSize: size,
        fontWeight: FontWeight.w700,
        letterSpacing: -size * 0.022,
        height: height,
        color: color ?? colors.label,
      );

  /// Letter-spaced small caps line in ochre ("THE PROGRAMME · WEEK 47").
  TextStyle get eyebrow => text.labelMedium!.copyWith(color: colors.accentText, fontWeight: FontWeight.w700, letterSpacing: 1.4);
}
