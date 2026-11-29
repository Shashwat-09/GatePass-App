import 'package:get/get.dart';

import '../data/models/models.dart';
import '../features/splash/splash_screen.dart';
import '../features/auth/intro_screen.dart';
import '../features/auth/login_screen.dart';
import '../features/auth/otp_screen.dart';
import '../features/auth/profile_setup_screen.dart';
import '../features/home/home_shell.dart';
import '../features/home/city_picker_screen.dart';
import '../features/home/event_details_screen.dart';

/// What the event page is opened with from a list: the event itself (shown at
/// once, details load behind) and the hero tag its poster flies in on.
class EventLink {
  const EventLink(this.event, {this.heroTag});
  final EventModel event;
  final String? heroTag;
}

/// Opens an event from a card. [heroTag] must be the tag on that card's art
/// (unique on its screen: section + position + event id).
void openEvent(EventModel event, {String? heroTag, bool preventDuplicates = true}) =>
    Get.toNamed(Routes.eventDetails, arguments: EventLink(event, heroTag: heroTag), preventDuplicates: preventDuplicates);

class Routes {
  static const splash = '/';
  static const intro = '/intro';
  static const login = '/login';
  static const otp = '/otp';
  static const profileSetup = '/profile-setup';
  static const city = '/city';
  static const home = '/home';
  static const eventDetails = '/event';

  static final pages = <GetPage>[
    GetPage(name: splash, page: () => const SplashScreen()),
    // These replace the whole stack (after the splash, sign-in, sign-out): they
    // fade in. A sideways push is for drilling into something.
    GetPage(name: intro, page: () => const IntroScreen(), transition: Transition.fadeIn, transitionDuration: _fade),
    GetPage(name: login, page: () => const LoginScreen(), transition: Transition.fadeIn, transitionDuration: _fade),
    GetPage(name: otp, page: () => const OtpScreen()),
    GetPage(name: profileSetup, page: () => const ProfileSetupScreen(), transition: Transition.fadeIn, transitionDuration: _fade),
    GetPage(name: city, page: () => const CityPickerScreen(firstRun: true), transition: Transition.fadeIn, transitionDuration: _fade),
    GetPage(name: home, page: () => const HomeShell(), transition: Transition.fadeIn, transitionDuration: _fade),
    GetPage(name: eventDetails, page: () => const EventDetailsScreen()),
  ];

  static const _fade = Duration(milliseconds: 240);
}
