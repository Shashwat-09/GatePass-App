import 'dart:async';

import 'package:flutter_cashfree_pg_sdk/api/cferrorresponse/cferrorresponse.dart';
import 'package:flutter_cashfree_pg_sdk/api/cfpayment/cfwebcheckoutpayment.dart';
import 'package:flutter_cashfree_pg_sdk/api/cfpaymentgateway/cfpaymentgatewayservice.dart';
import 'package:flutter_cashfree_pg_sdk/api/cfsession/cfsession.dart';
import 'package:flutter_cashfree_pg_sdk/utils/cfenums.dart';
import 'package:flutter_cashfree_pg_sdk/utils/cfexceptions.dart';

/// How a Cashfree checkout ended.
sealed class CashfreeOutcome {
  const CashfreeOutcome();
}

/// The checkout says paid. Not proof: the server asks Cashfree before tickets go out.
class CashfreeDone extends CashfreeOutcome {
  const CashfreeDone(this.orderId);
  final String orderId;
}

class CashfreeCancelled extends CashfreeOutcome {
  const CashfreeCancelled();
}

class CashfreeFailed extends CashfreeOutcome {
  const CashfreeFailed(this.message);
  final String message;
}

/// Opens Cashfree's web checkout (UPI apps, cards, netbanking) for an order on
/// the distributor's own Cashfree account. Tests and the demo swap [instance].
class CashfreeCheckout {
  static CashfreeCheckout instance = CashfreeCheckout();

  Future<CashfreeOutcome> open({required String orderId, required String paymentSessionId, required bool sandbox}) {
    final done = Completer<CashfreeOutcome>();
    void finish(CashfreeOutcome o) {
      if (!done.isCompleted) done.complete(o);
    }

    try {
      final session = CFSessionBuilder()
          .setEnvironment(sandbox ? CFEnvironment.SANDBOX : CFEnvironment.PRODUCTION)
          .setOrderId(orderId)
          .setPaymentSessionId(paymentSessionId)
          .build();
      final payment = CFWebCheckoutPaymentBuilder().setSession(session).build();
      final service = CFPaymentGatewayService();
      service.setCallback(
        (id) => finish(CashfreeDone(id.isEmpty ? orderId : id)),
        (CFErrorResponse e, String _) => finish(outcomeForError(e.getCode(), e.getMessage())),
      );
      service.doPayment(payment);
    } on CFException catch (_) {
      finish(const CashfreeFailed('Couldn’t open the payment page. Pay by QR below instead.'));
    }
    return done.future;
  }

  /// A closed checkout comes back as an error too: that is a cancel.
  static CashfreeOutcome outcomeForError(String? code, String? message) {
    final text = '${code ?? ''} ${message ?? ''}'.toLowerCase();
    if (text.contains('cancel') || text.contains('dropped') || text.contains('closed') || text.contains('back pressed')) {
      return const CashfreeCancelled();
    }
    if (text.contains('network') || text.contains('internet') || text.contains('timeout')) {
      return const CashfreeFailed('Network error during payment. If money left your account, the tickets go out by themselves shortly.');
    }
    return const CashfreeFailed('Payment failed. Try again or use another UPI app.');
  }
}
