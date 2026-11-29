import 'dart:ui' show Color;

import 'package:intl/intl.dart';

final _inr = NumberFormat.currency(locale: 'en_IN', symbol: '₹', decimalDigits: 2);
final _inrWhole = NumberFormat.currency(locale: 'en_IN', symbol: '₹', decimalDigits: 0);

/// Formats integer paise as rupees (₹1,234.50; whole rupees drop the decimals).
String formatPaise(int paise) => paise % 100 == 0 ? _inrWhole.format(paise / 100) : _inr.format(paise / 100);

final _mobile = RegExp(r'^[6-9]\d{9}$');

/// A 10-digit Indian mobile number (no country code).
bool isIndianMobile(String? v) => v != null && _mobile.hasMatch(v);

final _hexColor = RegExp(r'^#[0-9a-fA-F]{6}$');

/// "#RRGGBB" from the server as an opaque colour; null when it isn't one.
Color? parseHexColor(String? hex) => hex != null && _hexColor.hasMatch(hex) ? Color(int.parse('FF${hex.substring(1)}', radix: 16)) : null;
