import 'dart:async';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:get/get.dart';
import 'package:intl/intl.dart';

import '../../app/routes.dart';
import '../../app/theme.dart';
import '../../core/di.dart';
import '../../core/format.dart';
import '../../data/models/models.dart';
import '../../data/repositories/event_repository.dart';
import '../../widgets/common.dart';
import '../../widgets/event_badge.dart';
import '../../widgets/event_card.dart';
import '../../widgets/motion.dart';
import '../artist/artist_screen.dart';
import '../controllers/home_controller.dart';

/// Search events, venues, genres and artists (debounced 300 ms).
class SearchScreen extends StatefulWidget {
  const SearchScreen({super.key});
  @override
  State<SearchScreen> createState() => _SearchScreenState();
}

class _SearchScreenState extends State<SearchScreen> {
  final _repo = sl<EventRepository>();
  Timer? _debounce;
  List<EventModel> _events = [];
  List<ArtistModel> _artists = [];
  bool _loading = false;
  bool _queried = false;
  String? _error;
  String _query = '';
  /// Each search gets a number; only the newest one may show its answer
  /// (a slow reply to "ar" must not replace the results for "arijit").
  int _run = 0;

  String? get _cityId => Get.isRegistered<HomeController>() ? Get.find<HomeController>().city.value?.id : null;

  void _onChanged(String q) {
    _debounce?.cancel();
    _query = q.trim();
    if (_query.length < 2) {
      _run++; // whatever is still in flight is no longer wanted
      setState(() {
        _events = [];
        _artists = [];
        _queried = false;
        _loading = false;
        _error = null;
      });
      return;
    }
    _debounce = Timer(const Duration(milliseconds: 300), () => _search(_query));
  }

  Future<void> _search(String q) async {
    final run = ++_run;
    setState(() {
      _loading = true;
      _queried = true;
      _error = null;
    });
    final r = await _repo.searchAll(q, cityId: _cityId);
    if (!mounted || run != _run) return;
    setState(() {
      _loading = false;
      if (r.isOk) {
        _events = r.data?.events ?? [];
        _artists = r.data?.artists ?? [];
      } else {
        _error = r.error ?? 'Search didn’t work. Please try again.';
      }
    });
  }

  @override
  void dispose() {
    _debounce?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final hasResults = _events.isNotEmpty || _artists.isNotEmpty;
    final Widget body;
    if (_error != null) {
      body = StateView.error(_error!, key: const ValueKey('error'), onRetry: () => _search(_query));
    } else if (!_queried) {
      body = const StateView.empty('Search by event, artist, venue or genre', key: ValueKey('hint'));
    } else if (!hasResults) {
      // The spinner only stands in while there is nothing to show; typing on
      // keeps the last results on screen until the new ones arrive.
      body = _loading ? const StateView.loading(key: ValueKey('loading')) : const StateView.empty('No results. Try another search.', key: ValueKey('none'));
    } else {
      body = ListView(key: const ValueKey('results'), children: [
        if (_artists.isNotEmpty) ...[
          const SectionHeader('Artists'),
          ..._artists.map((a) => ListTile(
                leading: CircleAvatar(
                  backgroundColor: context.colors.tint.withValues(alpha: 0.1),
                  backgroundImage: a.imageUrl.isEmpty ? null : sizedNetworkImage(a.imageUrl, size: 40),
                ),
                title: Text(a.name),
                subtitle: a.occupation == null ? null : Text(a.occupation!),
                onTap: () => Get.to(() => ArtistScreen(slug: a.slug, name: a.name)),
              )),
        ],
        if (_events.isNotEmpty) ...[
          const SectionHeader('Events'),
          ..._events.map((e) => ListTile(
                leading: ClipRRect(
                  borderRadius: BorderRadius.circular(AppRadius.sm),
                  child: e.imageUrl.isEmpty
                      ? Container(width: 56, height: 56, color: context.colors.tint.withValues(alpha: 0.1))
                      : CachedNetworkImage(imageUrl: e.imageUrl, width: 56, height: 56, fit: BoxFit.cover, memCacheWidth: 200),
                ),
                title: Text(e.title, maxLines: 1, overflow: TextOverflow.ellipsis),
                subtitle: Text([
                  if (e.date != null) DateFormat('EEE, d MMM').format(e.date!),
                  e.venueName,
                  if (e.priceFrom > 0) formatPaise(e.priceFrom.toInt()),
                ].join(' · ')),
                trailing: EventBadgeChip(e.badge, dense: true),
                onTap: () => Get.toNamed(Routes.eventDetails, arguments: e),
              )),
        ],
      ]);
    }
    return GlassScaffold(
      appBar: AppBar(
        title: TextField(
          autofocus: true,
          decoration: const InputDecoration(hintText: 'Search events, artists…', border: InputBorder.none, filled: false),
          onChanged: _onChanged,
        ),
        // A thin bar says "searching" without taking the results away.
        bottom: _loading && hasResults
            ? PreferredSize(preferredSize: const Size.fromHeight(2), child: LinearProgressIndicator(minHeight: 2, color: context.colors.tint, backgroundColor: Colors.transparent))
            : null,
      ),
      body: FadeSwitch(child: body),
    );
  }
}
