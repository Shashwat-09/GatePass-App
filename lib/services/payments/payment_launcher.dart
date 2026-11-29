import 'dart:async';

import 'package:flutter_cashfree_pg_sdk/api/cferrorresponse/cferrorresponse.dart';
import 'package:flutter_cashfree_pg_sdk/api/cfpayment/cfwebcheckoutpayment.dart';
import 'package:flutter_cashfree_pg_sdk/api/cfpaymentgateway/cfpaymentgatewayservice.dart';
import 'package:flutter_cashfree_pg_sdk/api/cfsession/cfsession.dart';
import 'package:flutter_cashfree_pg_sdk/utils/cfenums.dart';
import 'package:flutter_cashfree_pg_sdk/utils/cfexceptions.dart';
import 'package:gatepass_ui/widgets.dart' show UpiCheckoutResult, UpiCheckoutScreen;
import 'package:get/get.dart';
import 'package:razorpay_flutter/razorpay_flutter.dart';

import '../../core/constants.dart';
import '../../data/repositories/booking_repository.dart';

sealed class PaymentOutcome {
  const PaymentOutcome();
}

/// The SDK reported success. [payload] goes to the server for verification —
/// it is NOT proof of payment by itself.
class PaymentSucceeded extends PaymentOutcome {
  final Map<String, dynamic> payload;
  const PaymentSucceeded(this.payload);
}

class PaymentCancelled extends PaymentOutcome {
  const PaymentCancelled();
}

class PaymentFailed extends PaymentOutcome {
  final String message;
  const PaymentFailed(this.message);
}

/// Opens the payment gateway's checkout for a server-created order.
/// [isPaid] (optional) asks the server whether the payment has landed; hosted
/// checkouts (YouPI) use it to close themselves as soon as it has.
abstract class PaymentLauncher {
  Future<PaymentOutcome> pay(BookingQuote quote, {required String description, String? phone, String? email, Future<bool> Function()? isPaid});
}

/// Picks the checkout for the gateway the server chose for this order.
class GatewayLauncher implements PaymentLauncher {
  GatewayLauncher({PaymentLauncher? razorpay, PaymentLauncher? youpi, PaymentLauncher? cashfree})
      : _razorpay = razorpay ?? RazorpayLauncher(),
        _youpi = youpi ?? YouPiLauncher(),
        _cashfree = cashfree ?? CashfreeLauncher();
  final PaymentLauncher _razorpay;
  final PaymentLauncher _youpi;
  final PaymentLauncher _cashfree;

  /// The checkout for [gateway]; anything unknown keeps Razorpay, as before.
  PaymentLauncher launcherFor(String gateway) => switch (gateway) {
        'youpi' => _youpi,
        'cashfree' => _cashfree,
        _ => _razorpay,
      };

  @override
  Future<PaymentOutcome> pay(BookingQuote quote, {required String description, String? phone, String? email, Future<bool> Function()? isPaid}) =>
      launcherFor(quote.gateway).pay(quote, description: description, phone: phone, email: email, isPaid: isPaid);
}

/// Opens Cashfree's checkout for one order and reports back once. The real one
/// drives the SDK; tests pass a fake.
typedef CashfreeOpen = void Function({
  required String orderId,
  required String paymentSessionId,
  required bool sandbox,
  required void Function(String orderId) onVerify,
  required void Function(String? code, String? message) onError,
});

/// Cashfree Payments web checkout (UPI, cards, netbanking, wallets) with the
/// order's payment session from the server. The SDK's "verify" callback is
/// not proof of payment: the server asks Cashfree before issuing tickets.
class CashfreeLauncher implements PaymentLauncher {
  CashfreeLauncher({CashfreeOpen? open}) : _open = open ?? _openSdk;
  final CashfreeOpen _open;

  @override
  Future<PaymentOutcome> pay(BookingQuote quote, {required String description, String? phone, String? email, Future<bool> Function()? isPaid}) {
    final session = quote.paymentSessionId;
    if (session == null || session.isEmpty || quote.orderRef.isEmpty) {
      return Future.value(const PaymentFailed('Couldn’t open the payment page. Please try again.'));
    }
    final done = Completer<PaymentOutcome>();
    void finish(PaymentOutcome o) {
      if (!done.isCompleted) done.complete(o);
    }

    try {
      _open(
        orderId: quote.orderRef,
        paymentSessionId: session,
        sandbox: quote.gatewayEnv != 'production',
        onVerify: (orderId) => finish(PaymentSucceeded({'cashfree_order_id': orderId.isEmpty ? quote.orderRef : orderId})),
        onError: (code, message) => finish(outcomeForError(code, message)),
      );
    } catch (_) {
      finish(const PaymentFailed('Couldn’t open the payment page. Please try again.'));
    }
    return done.future;
  }

  /// Cashfree reports a closed checkout through its error callback too; those
  /// are a cancel (tickets stay held), like Razorpay's PAYMENT_CANCELLED.
  static PaymentOutcome outcomeForError(String? code, String? message) {
    final text = '${code ?? ''} ${message ?? ''}'.toLowerCase();
    if (text.contains('cancel') || text.contains('dropped') || text.contains('closed') || text.contains('back pressed')) {
      return const PaymentCancelled();
    }
    if (text.contains('network') || text.contains('internet') || text.contains('timeout')) {
      return const PaymentFailed('Network error during payment. If money was debited, your tickets will appear shortly.');
    }
    return const PaymentFailed('Payment failed. Please try again or use another method.');
  }

  static void _openSdk({
    required String orderId,
    required String paymentSessionId,
    required bool sandbox,
    required void Function(String orderId) onVerify,
    required void Function(String? code, String? message) onError,
  }) {
    try {
      final session = CFSessionBuilder()
          .setEnvironment(sandbox ? CFEnvironment.SANDBOX : CFEnvironment.PRODUCTION)
          .setOrderId(orderId)
          .setPaymentSessionId(paymentSessionId)
          .build();
      final payment = CFWebCheckoutPaymentBuilder().setSession(session).build();
      final service = CFPaymentGatewayService();
      service.setCallback(onVerify, (CFErrorResponse e, String _) => onError(e.getCode(), e.getMessage()));
      service.doPayment(payment);
    } on CFException catch (e) {
      onError('sdk_error', e.message);
    }
  }
}

/// YouPI: our own UPI gateway's hosted page (QR + GPay/PhonePe/Paytm buttons).
/// The server confirms the payment when YouPI sees the bank's credit alert.
class YouPiLauncher implements PaymentLauncher {
  @override
  Future<PaymentOutcome> pay(BookingQuote quote, {required String description, String? phone, String? email, Future<bool> Function()? isPaid}) async {
    final url = quote.checkoutUrl;
    final ctx = Get.context;
    if (url == null || ctx == null) return const PaymentFailed('Couldn’t open the payment page. Please try again.');
    final r = await UpiCheckoutScreen.open(ctx, url: url, title: 'Pay ${AppConfig.appName}', returnUrlPrefix: '${AppConfig.baseUrl}pay/done', isPaid: isPaid);
    return switch (r) {
      UpiCheckoutResult.cancelled => const PaymentCancelled(),
      // The server checks with YouPI either way; nothing here is proof of payment.
      _ => const PaymentSucceeded({'youpi': true}),
    };
  }
}

/// Razorpay Standard Checkout (UPI, cards, netbanking, wallets).
class RazorpayLauncher implements PaymentLauncher {
  @override
  Future<PaymentOutcome> pay(BookingQuote quote, {required String description, String? phone, String? email, Future<bool> Function()? isPaid}) {
    final rp = Razorpay();
    final done = Completer<PaymentOutcome>();
    void finish(PaymentOutcome o) {
      if (!done.isCompleted) done.complete(o);
      rp.clear();
    }

    rp.on(Razorpay.EVENT_PAYMENT_SUCCESS, (PaymentSuccessResponse r) {
      finish(PaymentSucceeded({
        'razorpay_payment_id': r.paymentId,
        'razorpay_order_id': r.orderId,
        'razorpay_signature': r.signature,
      }));
    });
    rp.on(Razorpay.EVENT_PAYMENT_ERROR, (PaymentFailureResponse r) {
      finish(r.code == Razorpay.PAYMENT_CANCELLED
          ? const PaymentCancelled()
          : PaymentFailed(r.code == Razorpay.NETWORK_ERROR
              ? 'Network error during payment. If money was debited, your tickets will appear shortly.'
              : 'Payment failed. Please try again or use another method.'));
    });
    rp.on(Razorpay.EVENT_EXTERNAL_WALLET, (ExternalWalletResponse r) {
      finish(const PaymentFailed('External wallets are not supported. Please choose another method.'));
    });

    rp.open({
      'key': quote.gatewayKey,
      'order_id': quote.orderRef,
      'amount': quote.payablePaise,
      'currency': 'INR',
      'name': AppConfig.appName,
      'description': description,
      'prefill': {if (phone != null) 'contact': '+91$phone', if (email != null) 'email': email},
      'retry': {'enabled': true, 'max_count': 3},
      'timeout': 600,
    });
    return done.future;
  }
}
