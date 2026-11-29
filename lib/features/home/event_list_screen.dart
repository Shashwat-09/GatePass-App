import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:get/get.dart';

import '../../app/routes.dart';
import '../../app/theme.dart';
import '../../core/di.dart';
import '../../data/models/models.dart';
import '../../data/repositories/event_repository.dart';
import '../../widgets/common.dart';
import '../../widgets/event_card.dart';
import '../../widgets/motion.dart';
import 'filter_screen.dart';

/// "See all" / popular events: paginated, filterable grid.
class EventListScreen extends StatefulWidget {
  const EventListScreen({super.key, required this.title, this.cityId, this.filter = const EventFilter()});
  final String title;
  final String? cityId;
  final EventFilter filter;
  @override
  State<EventListScreen> createState() => _EventListScreenState();
}

class _EventListScreenState extends State<EventListScreen> {
  final _repo = sl<EventRepository>();
  late EventFilter _filter = widget.filter;
  final _items = <EventModel>[];
  int _page = 1;
  int _total = 0;
  bool _loading = true;
  bool _more = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  int _run = 0;

  /// [fresh] (new filters): the old results no longer answer the question, so
  /// they go and the spinner shows. A pull-to-refresh keeps them on screen.
  Future<void> _load({bool fresh = false}) async {
    final run = ++_run;
    setState(() {
      if (fresh) _items.clear();
      _loading = _items.isEmpty;
      _error = null;
    });
    final r = await _repo.list(cityId: widget.cityId, filter: _filter);
    if (!mounted || run != _run) return;
    setState(() {
      _loading = false;
      if (r.isOk) {
        _page = 1;
        _items
          ..clear()
          ..addAll(r.data!.items);
        _total = r.data!.total;
      } else if (_items.isEmpty) {
        _error = r.error;
      }
    });
  }

  Future<void> _loadMore() async {
    if (_more || _loading || _items.length >= _total) return;
    final run = _run;
    setState(() => _more = true);
    final r = await _repo.list(cityId: widget.cityId, filter: _filter, page: _page + 1);
    if (!mounted) return;
    setState(() {
      _more = false;
      if (r.isOk && run == _run) {
        _page += 1;
        _items.addAll(r.data!.items);
      }
    });
  }

  Future<void> _openFilters() async {
    final f = await Get.to<EventFilter>(() => FilterScreen(initial: _filter, cityId: widget.cityId));
    if (f != null) {
      _filter = f;
      _load(fresh: true);
    }
  }

  @override
  Widget build(BuildContext context) {
    return GlassScaffold(
      appBar: AppBar(title: Text(widget.title), actions: [
        IconButton(
          tooltip: 'Filters',
          onPressed: _openFilters,
          icon: Badge(isLabelVisible: !_filter.isEmpty, label: Text('${_filter.count}'), child: const Icon(CupertinoIcons.slider_horizontal_3)),
        ),
      ]),
      body: FadeSwitch(
        child: _loading
            ? const StateView.loading(key: ValueKey('loading'))
            : _error != null
                ? StateView.error(_error!, key: const ValueKey('error'), onRetry: _load)
                : _items.isEmpty
                    ? const StateView.empty('No events match these filters', key: ValueKey('empty'))
                    : RefreshIndicator(
                        key: const ValueKey('list'),
                      onRefresh: _load,
                      child: NotificationListener<ScrollNotification>(
                        onNotification: (n) {
                          if (n.metrics.extentAfter < 400) _loadMore();
                          return false;
                        },
                        child: GridView.builder(
                          padding: const EdgeInsets.all(AppSpacing.md),
                          // Card = 4:3 image + ~72px of text; this ratio leaves room at any column width.
                          gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
                            maxCrossAxisExtent: 240, childAspectRatio: 0.74, crossAxisSpacing: 4, mainAxisSpacing: 8),
                          itemCount: _items.length,
                          itemBuilder: (_, i) => EventCard(
                            event: _items[i],
                            width: double.infinity,
                            heroTag: 'event-list:$i:${_items[i].id}',
                            onTap: () => openEvent(_items[i], heroTag: 'event-list:$i:${_items[i].id}'),
                          ),
                        ),
                      ),
                    ),
      ),
    );
  }
}
