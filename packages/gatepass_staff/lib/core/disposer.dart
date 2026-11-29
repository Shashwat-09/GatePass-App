import 'package:flutter/widgets.dart';

/// Disposes the text and scroll controllers a dialog or sheet uses when it
/// leaves the screen (after its closing animation, once the fields that used
/// them are gone). Put it at the root of the dialog:
///
///     final name = TextEditingController();
///     await showDialog(context: context, builder: (_) => Disposer(of: [name], child: AlertDialog(...)));
///     use(name.text); // still readable here
class Disposer extends StatefulWidget {
  const Disposer({super.key, required this.of, required this.child});
  final List<ChangeNotifier> of;
  final Widget child;
  @override
  State<Disposer> createState() => _DisposerState();
}

class _DisposerState extends State<Disposer> {
  late final List<ChangeNotifier> _owned = widget.of;

  @override
  void dispose() {
    for (final n in _owned) {
      n.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
