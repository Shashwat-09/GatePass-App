import 'dart:async';

import 'package:get/get.dart';

import '../../core/constants.dart';
import '../../core/di.dart';
import '../../data/models/models.dart';
import '../../data/repositories/event_repository.dart';
import '../../data/repositories/notification_repository.dart';
import '../../services/analytics/analytics.dart';
import '../../services/network/api_service.dart';
import '../../services/storage/local_storage.dart';

class HomeController extends GetxController {
  final _repo = sl<EventRepository>();
  final _storage = sl<LocalStorage>();

  /// True only while there is nothing to show yet. A refresh keeps the
  /// events on screen (no spinner in place of the page).
  final loading = true.obs;
  /// Set only when there is nothing to show; a failed refresh keeps the page.
  final error = RxnString();
  final events = <EventModel>[].obs;
  final city = Rxn<CityModel>();
  final unread = 0.obs;

  final explore = Rxn<ExploreData>();

  String get cityName => city.value?.name ?? 'Select city';
  List<EventModel> get visible => events;

  int _run = 0;

  @override
  void onInit() {
    super.onInit();
    final j = _storage.getJson(StorageKeys.city);
    if (j != null) city.value = CityModel.fromJson(j);
    load();
    refreshUnread();
  }

  Future<void> refreshUnread() async {
    try {
      unread.value = await sl<NotificationRepository>().unreadCount();
    } catch (_) {
      // The badge is a nicety; never let it break Home.
    }
  }

  Future<void> load() async {
    final run = ++_run;
    final cityId = city.value?.id;
    error.value = null;
    loading.value = events.isEmpty;
    // Explore (artists, collections) doesn't wait for the feed: both go out together.
    unawaited(_loadExplore(run, cityId));
    ApiResult<List<EventModel>> r;
    try {
      r = await _repo.highlights(cityId: cityId);
    } catch (_) {
      r = const ApiResult.fail(ApiResult.badResponse, code: 'BAD_RESPONSE');
    }
    if (run != _run) return; // the city changed (or a newer refresh started) meanwhile
    loading.value = false; // always ends, whatever came back
    if (r.isOk) {
      events.assignAll(r.data ?? []);
      sl<Analytics>().viewHome(cityName, events.isEmpty ? 0 : 1);
    } else if (events.isEmpty) {
      error.value = r.error;
    }
  }

  Future<void> _loadExplore(int run, String? cityId) async {
    try {
      final x = await _repo.explore(cityId: cityId);
      if (run == _run && x.isOk) explore.value = x.data;
    } catch (_) {
      // Optional sections: Home works without them.
    }
  }

  Future<void> setCity(CityModel c) async {
    final changed = city.value?.id != c.id;
    city.value = c;
    if (changed) {
      // Another city's events aren't worth keeping on screen while this one loads.
      events.clear();
      explore.value = null;
    }
    await _storage.setJson(StorageKeys.city, c.toJson());
    sl<Analytics>().citySelected(c.name);
    await load();
  }
}
