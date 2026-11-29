import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:intl/intl.dart';

import '../app/theme.dart';
import '../core/format.dart';
import '../data/models/models.dart';
import 'common.dart';
import 'event_badge.dart';

/// "Tickets live Sat 22 Nov" while sales haven't opened; otherwise the price.
String goLiveOrPrice(EventModel e) {
  final at = e.badge.opensAt;
  if (e.badge.key == 'opening_soon' && at != null) return 'Tickets live ${DateFormat('EEE d MMM, h:mm a').format(at)}';
  return e.priceFrom > 0 ? 'From ${formatPaise(e.priceFrom.toInt())}' : 'Free';
}

/// A network image decoded at about the size it is shown (avatars, logos)
/// instead of the size it was uploaded. [size] is the widget's width in
/// logical pixels; three device pixels each covers every phone.
ImageProvider sizedNetworkImage(String url, {required double size}) =>
    ResizeImage(CachedNetworkImageProvider(url), width: (size * 3).round());

/// Event art; events without a picture (or while it loads) get the event's
/// own generated colour mix, varied by [seed], instead of a grey box.
class EventArt extends StatelessWidget {
  const EventArt(this.url, {super.key, this.radius = AppRadius.md, this.memCacheWidth = cardWidth, this.seed, this.lowResFirst = false});

  /// Decode width every card uses. One value, so the copy a card already
  /// decoded can stand in on the event page while the sharper one loads.
  static const cardWidth = 720;

  final String url;
  final double radius;
  final int memCacheWidth;
  final String? seed;
  /// Show the card-size copy (already in memory when arriving from a list)
  /// until this size has loaded: no flash of placeholder under a hero.
  final bool lowResFirst;
  @override
  Widget build(BuildContext context) {
    final Widget ph = PosterArt(seed: seed ?? url);
    Widget image(int width, Widget placeholder, {Duration fadeIn = const Duration(milliseconds: 250)}) => CachedNetworkImage(
          imageUrl: url,
          fit: BoxFit.cover,
          memCacheWidth: width,
          fadeInDuration: fadeIn,
          fadeOutDuration: fadeIn,
          placeholder: (_, __) => placeholder,
          errorWidget: (_, __, ___) => placeholder,
        );
    return ClipRRect(
      borderRadius: BorderRadius.circular(radius),
      child: url.isEmpty
          ? ph
          : lowResFirst && memCacheWidth != cardWidth
              ? image(memCacheWidth, image(cardWidth, ph, fadeIn: Duration.zero))
              : image(memCacheWidth, ph),
    );
  }
}

/// Horizontal-rail event card (Home, Search). Its height comes from
/// [EventCard.railHeight], which follows the person's text size.
class EventCard extends StatelessWidget {
  const EventCard({super.key, required this.event, this.onTap, this.width = 232, this.heroTag});
  final EventModel event;
  final VoidCallback? onTap;
  final double width;
  /// The art flies to the event page on this tag. Must be unique on the
  /// screen: the same event can sit in two rails, so name the rail in it.
  final String? heroTag;

  static const _imageRatio = 4 / 3;

  /// Height a rail needs for cards of [width] at the current text size
  /// (image + two-line title + date + price, nothing truncated by the box).
  static double railHeight(BuildContext context, {double width = 232}) =>
      width / _imageRatio + 10 + textBlockHeight(context, context.text.titleMedium, lines: 2) + 2 + textBlockHeight(context, context.text.bodySmall, lines: 2) + 6;

  @override
  Widget build(BuildContext context) {
    final dateStr = event.date == null ? '' : DateFormat('EEE d MMM · h:mm a').format(event.date!);
    final price = goLiveOrPrice(event);
    final Widget art = EventArt(event.imageUrl, seed: event.id);
    return Semantics(
      button: true,
      label: '${event.title}, ${dateStr.isEmpty ? event.venueName : dateStr}, $price',
      excludeSemantics: true,
      child: PressScale(
        enabled: onTap != null,
        child: GestureDetector(
          onTap: onTap,
          child: SizedBox(
            width: width,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Stack(children: [
                  AspectRatio(aspectRatio: _imageRatio, child: heroTag == null ? art : Hero(tag: heroTag!, child: art)),
                  Positioned(left: 8, top: 8, child: EventBadgeChip(event.badge, dense: true, onImage: true)),
                ]),
                const SizedBox(height: 10),
                Text(event.title, maxLines: 2, overflow: TextOverflow.ellipsis, style: context.text.titleMedium),
                const SizedBox(height: 2),
                Text(dateStr.isEmpty ? event.venueName : dateStr, maxLines: 1, overflow: TextOverflow.ellipsis, style: context.text.bodySmall),
                Text(price, style: context.text.bodySmall!.copyWith(color: context.colors.label, fontWeight: FontWeight.w600)),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
