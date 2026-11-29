import 'package:flutter_test/flutter_test.dart';
import 'package:gatepass/data/models/models.dart';
import 'package:gatepass/features/controllers/booking_controller.dart';
import 'package:gatepass/services/payments/payment_launcher.dart';
import 'package:http/http.dart' as http;

import 'helpers.dart';

void main() {
  late Deps d;
  late BookingController c;
  late EventModel ev;

  setUp(() async {
    d = await setUpDeps();
    ev = EventModel.fromJson(eventJson());
    c = BookingController()..start(ev);
  });

  test('no per-person limit: only stock and the tier minimum; typed quantities clamp to what is left', () {
    final ga = ev.tiers.first;
    final vip = ev.tiers.last; // minQty 2, remaining 2
    c.inc(vip);
    expect(c.qtyFor(vip.id), 2); // jumps straight to the minimum
    c.dec(vip);
    expect(c.qtyFor(vip.id), 0); // below minimum → removed
    for (var i = 0; i < 10; i++) {
      c.inc(ga);
    }
    expect(c.totalQty, 10); // past the old 6-per-person cap
    c.setQty(ga, 100000);
    expect(c.qtyFor(ga.id), ga.remaining); // can't go past what's left
    c.setQty(vip, 1);
    expect(c.qtyFor(vip.id), 2); // typed below the minimum → the minimum
    c.setQty(ga, 0);
    expect(c.qtyFor(ga.id), 0);
  });

  test('successful payment: SDK result is verified by the server before tickets show', () async {
    d.backend.json('POST', 'api/payment/book-ticket', quoteJson());
    d.backend.json('POST', 'api/payment/process-order', {'bookingStatus': 'confirmed', 'tickets': [ticketJson('t1')], 'invoiceUrl': null});
    c.inc(ev.tiers.first);
    expect(await c.createOrder(), isTrue);
    expect(await c.pay(), isTrue);
    expect(d.payments.opened, 1);
    expect(d.backend.callsTo('api/payment/process-order').single.body['gatewayPayload']['razorpay_signature'], 'sig');
    expect(c.payState.value, PayState.done);
    expect(c.tickets.single.id, 't1');
  });

  test('cancelled checkout keeps the order for a retry; leaving releases it', () async {
    d.backend.json('POST', 'api/payment/book-ticket', quoteJson());
    d.backend.json('POST', 'api/payment/cancel', {'bookingStatus': 'failed'});
    d.payments.next = const PaymentCancelled();
    c.inc(ev.tiers.first);
    await c.createOrder();
    expect(await c.pay(), isFalse);
    expect(c.quote.value, isNotNull);
    expect(c.error.value, contains('cancelled'));
    expect(d.backend.callsTo('api/payment/process-order'), isEmpty);
    c.abandon();
    await Future<void>.delayed(Duration.zero);
    expect(d.backend.callsTo('api/payment/cancel'), hasLength(1));
  });

  test('server-rejected payment shows the reason and needs a new order', () async {
    d.backend.json('POST', 'api/payment/book-ticket', quoteJson());
    d.backend.on('POST', 'api/payment/process-order', (_) async => FakeBackend.err('PAYMENT_FAILED', 'Amount mismatch', 422));
    c.inc(ev.tiers.first);
    await c.createOrder();
    expect(await c.pay(), isFalse);
    expect(c.error.value, 'Amount mismatch');
    expect(c.quote.value, isNull);
  });

  test('YouPI: paid by UPI, the app waits for the bank instead of failing, then shows tickets', () async {
    pendingPoll = const Duration(milliseconds: 5);
    pendingWait = const Duration(seconds: 2);
    d.backend.json('POST', 'api/payment/book-ticket', {...quoteJson(gateway: 'youpi'), 'checkoutUrl': 'https://pay.example/checkout/p1'});
    var asks = 0;
    d.backend.on('POST', 'api/payment/process-order', (_) async => ++asks < 3
        ? FakeBackend.err('PAYMENT_PENDING', 'Waiting for the bank to confirm your UPI payment', 202)
        : FakeBackend.ok({'bookingStatus': 'confirmed', 'tickets': [ticketJson('t1')], 'invoiceUrl': null}));
    d.payments.next = const PaymentSucceeded({'youpi': true});
    c.inc(ev.tiers.first);
    await c.createOrder();
    expect(c.quote.value!.checkoutUrl, 'https://pay.example/checkout/p1');
    expect(await c.pay(), isTrue);
    expect(asks, 3);
    expect(c.waitingForBank.value, isFalse);
    expect(c.tickets.single.id, 't1');
  });

  test('YouPI: if the bank is slow, the order is kept and nobody is told to pay again', () async {
    pendingPoll = const Duration(milliseconds: 5);
    pendingWait = const Duration(milliseconds: 40);
    d.backend.json('POST', 'api/payment/book-ticket', quoteJson(gateway: 'youpi'));
    d.backend.on('POST', 'api/payment/process-order', (_) async => FakeBackend.err('PAYMENT_PENDING', 'Waiting', 202));
    d.payments.next = const PaymentSucceeded({'youpi': true});
    c.inc(ev.tiers.first);
    await c.createOrder();
    expect(await c.pay(), isFalse);
    expect(c.errorCode.value, 'PAYMENT_PENDING');
    expect(c.error.value, contains('Don’t pay again'));
    expect(c.quote.value, isNotNull); // still ours: the webhook confirms it later
    expect(c.payState.value, PayState.idle);
    // Leaving the screen now must not cancel an order the bank may have paid.
    d.backend.json('POST', 'api/payment/cancel', {'bookingStatus': 'failed'});
    c.abandon();
    await Future<void>.delayed(Duration.zero);
    expect(d.backend.callsTo('api/payment/cancel'), isEmpty);
    expect(c.quote.value, isNull);
  });

  test('paid at the gateway but the server could not be reached: leaving does not cancel the order', () async {
    d.backend.json('POST', 'api/payment/book-ticket', quoteJson());
    d.backend.json('POST', 'api/payment/cancel', {'bookingStatus': 'failed'});
    d.backend.on('POST', 'api/payment/process-order', (_) async => throw http.ClientException('offline'));
    c.inc(ev.tiers.first);
    await c.createOrder();
    expect(await c.pay(), isFalse); // gateway said paid; verification never got through
    expect(c.error.value, isNotNull);
    c.abandon();
    await Future<void>.delayed(Duration.zero);
    expect(d.backend.callsTo('api/payment/cancel'), isEmpty);

    // A fresh order that was simply not paid is still released on leaving.
    d.payments.next = const PaymentCancelled();
    expect(await c.createOrder(), isTrue);
    expect(await c.pay(), isFalse);
    c.abandon();
    await Future<void>.delayed(Duration.zero);
    expect(d.backend.callsTo('api/payment/cancel'), hasLength(1));
  });

  test('sold out at checkout surfaces the server message', () async {
    d.backend.on('POST', 'api/payment/book-ticket', (_) async => FakeBackend.err('SOLD_OUT', 'General is sold out', 409));
    c.inc(ev.tiers.first);
    expect(await c.createOrder(), isFalse);
    expect(c.errorCode.value, 'SOLD_OUT');
    expect(c.error.value, 'General is sold out');
  });
}
