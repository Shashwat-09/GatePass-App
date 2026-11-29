import 'dart:async';

import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// The little things: a haptic and (optionally) a short sound for taps,
/// successes, sends and errors. Sounds respect the phone's silent switch /
/// ringer mode and mix with music instead of pausing it (like Apple Pay).
///
/// Each kind of moment feels different, so it can be told apart without
/// looking: one tick for a tap, a firm thud for committing (swipe to pay), a
/// rising pair for success, three knocks for an error. The gate scanner has
/// its own, louder set ([admit], [alreadyUsed], [denied]).
///
/// Apps persist the two switches ([haptics], [sounds]) and set them at start.
class Delight {
  Delight._();

  /// Vibration feedback on taps and results.
  static bool haptics = true;

  /// Short sounds on taps and results.
  static bool sounds = true;

  /// Turned off in widget tests (no audio plugin there).
  @visibleForTesting
  static bool silent = false;

  /// Sound name → playback volume. The files are made by tool/make_sounds.py.
  static const _volumes = <String, double>{
    'tap': 0.35,
    'success': 0.8,
    'send': 0.8,
    'error': 0.8,
    'admit': 1.0,
    'caution': 1.0,
    'deny': 1.0,
  };

  static final Map<String, AudioPlayer> _players = {};
  static Future<void>? _warming;
  static DateTime _lastTry = DateTime.fromMillisecondsSinceEpoch(0);
  static DateTime _lastTap = DateTime.fromMillisecondsSinceEpoch(0);

  static bool get _ios => defaultTargetPlatform == TargetPlatform.iOS;

  /// Loads the sounds so the first one plays without delay. Safe to call
  /// again: a failed load is retried (at most twice a minute).
  static Future<void> warmUp() {
    if (silent || kIsWeb || _players.length == _volumes.length) return Future.value();
    final running = _warming;
    if (running != null) return running;
    final now = DateTime.now();
    if (now.difference(_lastTry) < const Duration(seconds: 30)) return Future.value();
    _lastTry = now;
    return _warming = _load().whenComplete(() => _warming = null);
  }

  static Future<void> _load() async {
    try {
      // Follow the silent switch / ringer mode and play over music without
      // pausing it. Built by hand: the plugin's generic "respect silence +
      // mix with others" flags are refused on iOS, where the ambient category
      // already mixes on its own.
      await AudioPlayer.global.setAudioContext(AudioContext(
        android: const AudioContextAndroid(
          isSpeakerphoneOn: false,
          stayAwake: false,
          contentType: AndroidContentType.sonification,
          usageType: AndroidUsageType.notificationRingtone,
          audioFocus: AndroidAudioFocus.none,
        ),
        iOS: AudioContextIOS(category: AVAudioSessionCategory.ambient, options: const {}),
      ));
      for (final e in _volumes.entries) {
        if (_players.containsKey(e.key)) continue;
        final p = AudioPlayer(playerId: 'delight-${e.key}');
        p.audioCache = AudioCache(prefix: 'packages/gatepass_ui/assets/sounds/');
        await p.setPlayerMode(PlayerMode.lowLatency);
        await p.setReleaseMode(ReleaseMode.stop);
        await p.setVolume(e.value);
        await p.setSource(AssetSource('${e.key}.wav'));
        _players[e.key] = p;
      }
    } catch (e) {
      debugPrint('Delight: sounds unavailable ($e)');
    }
  }

  static void _play(String name) {
    if (!sounds || silent) return;
    final p = _players[name];
    if (p == null) {
      unawaited(warmUp());
      return;
    }
    unawaited(() async {
      try {
        // Restart from the top (a second tap while the first still rings).
        if (p.state == PlayerState.playing) await p.stop();
        await p.resume();
      } catch (_) {}
    }());
  }

  /// Plays [steps] one after another, [gapMs] apart.
  static Future<void> _buzz(List<Future<void> Function()> steps, [int gapMs = 70]) async {
    if (!haptics || silent) return;
    for (var i = 0; i < steps.length; i++) {
      if (i > 0) await Future<void>.delayed(Duration(milliseconds: gapMs));
      try {
        await steps[i]();
      } catch (_) {}
    }
  }

  /// A light tick: buttons, steppers, tabs, toggles.
  static void tap({bool sound = true}) {
    unawaited(_buzz([HapticFeedback.selectionClick]));
    if (!sound) return;
    // Held steppers and fast typing: one tick sound per 45 ms is plenty.
    final now = DateTime.now();
    if (now.difference(_lastTap) < const Duration(milliseconds: 45)) return;
    _lastTap = now;
    _play('tap');
  }

  /// The faintest tick, felt only: a slider passing a notch, the swipe knob
  /// reaching the point where letting go will confirm.
  static void tick() => unawaited(_buzz([HapticFeedback.selectionClick]));

  /// A firmer tap for important buttons (Continue, Save, Confirm).
  static void press() {
    unawaited(_buzz([HapticFeedback.lightImpact]));
    _play('tap');
  }

  /// A deliberate gesture completed (swipe to pay, swipe to send): a solid
  /// thud that says "done your part". The result has its own feedback
  /// ([success], [sent] or [error]) once the server answers.
  static void commit() {
    unawaited(_buzz([HapticFeedback.mediumImpact]));
    _play('tap');
  }

  /// Order placed, payment confirmed, saved.
  static void success() {
    unawaited(_buzz(_ios ? [HapticFeedback.successNotification] : [HapticFeedback.mediumImpact, HapticFeedback.lightImpact], 90));
    _play('success');
  }

  /// Tickets shared or sent.
  static void sent() {
    unawaited(_buzz([HapticFeedback.lightImpact, HapticFeedback.mediumImpact], 110));
    _play('send');
  }

  /// Something went wrong (payment failed, wrong code, could not save).
  static void error() {
    unawaited(_buzz(_ios ? [HapticFeedback.errorNotification] : [HapticFeedback.heavyImpact, HapticFeedback.heavyImpact, HapticFeedback.heavyImpact], 85));
    _play('error');
  }

  /// A gentle nudge without sound (e.g. the hold timer is running out).
  static void warning() => unawaited(_buzz(_ios ? [HapticFeedback.warningNotification] : [HapticFeedback.mediumImpact]));

  // ── Gate scanner ──────────────────────────────────────────────────────
  // Three results, three different sounds and buzzes, loud enough for a
  // venue: staff can tell them apart without looking at the phone.

  /// ADMIT: a bright rising beep and one firm pulse.
  static void admit() {
    unawaited(_buzz(_ios ? [HapticFeedback.successNotification] : [HapticFeedback.heavyImpact]));
    _play('admit');
  }

  /// ALREADY USED: three even knocks and two pulses (stop and look).
  static void alreadyUsed() {
    unawaited(_buzz(_ios ? [HapticFeedback.warningNotification] : [HapticFeedback.heavyImpact, HapticFeedback.heavyImpact], 160));
    _play('caution');
  }

  /// INVALID / wrong event / not valid today: a low double buzz and a long
  /// vibration.
  static void denied() {
    unawaited(_buzz(_ios ? [HapticFeedback.errorNotification, HapticFeedback.heavyImpact] : [HapticFeedback.vibrate, HapticFeedback.vibrate, HapticFeedback.vibrate], 120));
    _play('deny');
  }
}
