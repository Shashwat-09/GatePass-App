import 'package:flutter/material.dart';
import 'package:get/get.dart';

/// Small shared motion pieces. All of them stand still when the person has
/// asked the system for reduced motion (`MediaQuery.disableAnimations`).

/// How long a state change (loading → content, one tab → another) takes.
const kFade = Duration(milliseconds: 200);

Duration _fade(BuildContext context, Duration d) => MediaQuery.disableAnimationsOf(context) ? Duration.zero : d;

/// Cross-fades between screen states (loading, content, empty, error).
/// Give each state its own [Key]; a rebuild with the same key (fresh data in
/// the same list) does not animate, so refreshing never blanks the content.
class FadeSwitch extends StatelessWidget {
  const FadeSwitch({super.key, required this.child, this.duration = kFade});
  final Widget child;
  final Duration duration;

  @override
  Widget build(BuildContext context) => AnimatedSwitcher(
        duration: _fade(context, duration),
        switchInCurve: Curves.easeOut,
        switchOutCurve: Curves.easeIn,
        layoutBuilder: (current, previous) => Stack(fit: StackFit.expand, children: [...previous, if (current != null) current]),
        child: child,
      );
}

/// An [IndexedStack] (every child stays alive) whose newly shown child fades
/// in, instead of snapping, when [index] changes.
class FadeIndexedStack extends StatefulWidget {
  const FadeIndexedStack({super.key, required this.index, required this.children, this.duration = kFade});
  final int index;
  final List<Widget> children;
  final Duration duration;
  @override
  State<FadeIndexedStack> createState() => _FadeIndexedStackState();
}

class _FadeIndexedStackState extends State<FadeIndexedStack> with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(vsync: this, duration: widget.duration, value: 1);
  late final Animation<double> _opacity = CurvedAnimation(parent: _c, curve: Curves.easeOut);

  @override
  void didUpdateWidget(FadeIndexedStack old) {
    super.didUpdateWidget(old);
    if (old.index == widget.index) return;
    if (MediaQuery.disableAnimationsOf(context)) {
      _c.value = 1;
    } else {
      _c.forward(from: 0);
    }
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      FadeTransition(opacity: _opacity, child: IndexedStack(index: widget.index, children: widget.children));
}

/// Fades a sliver in the first time it appears (content replacing a spinner).
/// Later rebuilds with fresh data don't animate again.
class SliverFadeIn extends StatelessWidget {
  const SliverFadeIn({super.key, required this.sliver, this.duration = kFade});
  final Widget sliver;
  final Duration duration;

  @override
  Widget build(BuildContext context) => TweenAnimationBuilder<double>(
        tween: Tween(begin: MediaQuery.disableAnimationsOf(context) ? 1 : 0, end: 1),
        duration: duration,
        curve: Curves.easeOut,
        builder: (_, v, child) => SliverOpacity(opacity: v, sliver: child),
        child: sliver,
      );
}

/// Opens [page] with a fade (full-screen viewers, "you've arrived" screens)
/// instead of the sideways push used for drilling into a list.
Future<T?>? fadeTo<T>(Widget Function() page, {dynamic arguments, bool preventDuplicates = true}) => Get.to<T>(
      page,
      arguments: arguments,
      preventDuplicates: preventDuplicates,
      transition: Transition.fadeIn,
      duration: const Duration(milliseconds: 220),
    );
