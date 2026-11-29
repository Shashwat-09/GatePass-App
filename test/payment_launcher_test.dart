import 'package:flutter_test/flutter_test.dart';
import 'package:gatepass/data/repositories/booking_repository.dart';
import 'package:gatepass/services/payments/payment_launcher.dart';

/// Records which checkout was opened.
class _Named implements PaymentLauncher {
  _Named(this.name);
  final String name;
  final opened = <String>[];
  @override
  Future<PaymentOutcome> pay(BookingQuote quote, {required String description, String? phone, String? email, Future<bool> Function()? isPaid}) async {
    opened.add(quote.orderRef);
    return PaymentSucceeded({'via': name});
  }
}

BookingQuote _quote(String gateway, {String? session = 'session_abc', String? env = 'sandbox', String orderRef = 'GP-ABCD1234-0a1b2c'}) => BookingQuote(
      bookingId: 'b1',
      bookingCode: 'GP-ABCD1234',
      basePaise: 100000,
      feePaise: 3000,
      taxPaise: 540,
      totalPaise: 103540,
      orderRef: orderRef,
      gateway: gateway,
      gatewayKey: gateway,
      paymentSessionId: session,
      gatewayEnv: env,
    );

void main() {
  group('GatewayLauncher picks the checkout the server chose', () {
    late _Named razorpay, youpi, cashfree;
    late GatewayLauncher launcher;
    setUp(() {
      razorpay = _Named('razorpay');
      youpi = _Named('youpi');
      cashfree = _Named('cashfree');
      launcher = GatewayLauncher(razorpay: razorpay, youpi: youpi, cashfree: cashfree);
    });

    for (final (gateway, expected) in [('cashfree', 'cashfree'), ('youpi', 'youpi'), ('razorpay', 'razorpay'), ('something-new', 'razorpay')]) {
      test('$gateway → $expected', () async {
        final out = await launcher.pay(_quote(gateway), description: 'Neon Nights');
        expect((out as PaymentSucceeded).payload, {'via': expected});
        expect(launcher.launcherFor(gateway), switch (expected) { 'cashfree' => cashfree, 'youpi' => youpi, _ => razorpay });
      });
    }
  });

  group('CashfreeLauncher', () {
    test('opens the order’s session and returns the order id for the server to verify', () async {
      late String opened, session;
      late bool isSandbox;
      final l = CashfreeLauncher(open: ({required orderId, required paymentSessionId, required sandbox, required onVerify, required onError}) {
        opened = orderId;
        session = paymentSessionId;
        isSandbox = sandbox;
        onVerify(orderId);
      });
      final out = await l.pay(_quote('cashfree', env: 'production'), description: 'x');
      expect(opened, 'GP-ABCD1234-0a1b2c');
      expect(session, 'session_abc');
      expect(isSandbox, isFalse);
      expect((out as PaymentSucceeded).payload, {'cashfree_order_id': 'GP-ABCD1234-0a1b2c'});
    });

    test('sandbox unless the server says production', () async {
      bool? isSandbox;
      final l = CashfreeLauncher(open: ({required orderId, required paymentSessionId, required sandbox, required onVerify, required onError}) {
        isSandbox = sandbox;
        onVerify(orderId);
      });
      await l.pay(_quote('cashfree', env: null), description: 'x');
      expect(isSandbox, isTrue);
    });

    test('a closed checkout is a cancel; other errors are failures, like Razorpay', () async {
      Future<PaymentOutcome> withError(String? code, String? message) =>
          CashfreeLauncher(open: ({required orderId, required paymentSessionId, required sandbox, required onVerify, required onError}) => onError(code, message))
              .pay(_quote('cashfree'), description: 'x');
      expect(await withError('action_cancelled', 'Transaction cancelled by user'), isA<PaymentCancelled>());
      expect(await withError(null, 'payment has been cancelled'), isA<PaymentCancelled>());
      expect(await withError('USER_DROPPED', null), isA<PaymentCancelled>());
      final net = await withError('network_error', 'No internet connection');
      expect((net as PaymentFailed).message, contains('Network error'));
      final failed = await withError('payment_failed', 'Card declined');
      expect((failed as PaymentFailed).message, 'Payment failed. Please try again or use another method.');
    });

    test('without a payment session it never opens the SDK', () async {
      var opened = false;
      final l = CashfreeLauncher(open: ({required orderId, required paymentSessionId, required sandbox, required onVerify, required onError}) => opened = true);
      final out = await l.pay(_quote('cashfree', session: null), description: 'x');
      expect(out, isA<PaymentFailed>());
      expect(opened, isFalse);
    });

    test('an SDK that throws is a failure, not a hang', () async {
      final l = CashfreeLauncher(open: ({required orderId, required paymentSessionId, required sandbox, required onVerify, required onError}) => throw StateError('no plugin'));
      expect(await l.pay(_quote('cashfree'), description: 'x'), isA<PaymentFailed>());
    });
  });

  test('BookingQuote reads the Cashfree session from book-ticket', () {
    final q = BookingQuote.fromJson({
      'bookingId': 'b1', 'bookingCode': 'GP-1', 'basePaise': 100, 'feePaise': 0, 'taxPaise': 0, 'totalPaise': 100, 'payablePaise': 100,
      'orderRef': 'GP-1-abcdef', 'gateway': 'cashfree', 'gatewayToken': 'cashfree', 'paymentSessionId': 'session_x', 'gatewayEnv': 'production',
    });
    expect(q.gateway, 'cashfree');
    expect(q.paymentSessionId, 'session_x');
    expect(q.gatewayEnv, 'production');
  });
}
