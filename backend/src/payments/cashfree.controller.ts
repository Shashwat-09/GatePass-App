import { Controller, HttpCode, Logger, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { DataSource } from 'typeorm';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { B2bService } from '../b2b/b2b.service';
import { BookingService } from '../booking/booking.service';
import { ApiError } from '../common/api-error';
import { PaymentEvent } from '../db/entities';
import { SkipGlobalRateLimit } from '../infra/rate-limit.guard';
import { CashfreeClient, CashfreeGateway, cashfreePaymentId } from './gateway';

/** The part of a Cashfree payment webhook we use (API version 2026-01-01). */
interface CashfreeWebhook {
  type: string; // PAYMENT_SUCCESS_WEBHOOK | PAYMENT_FAILED_WEBHOOK | PAYMENT_USER_DROPPED_WEBHOOK | …
  event_time?: string;
  data?: {
    order?: { order_id?: string; order_amount?: number | string; order_currency?: string };
    payment?: { cf_payment_id?: string | number; payment_status?: string; payment_amount?: number | string; payment_currency?: string; bank_reference?: string | null };
  };
}

/**
 * Signed webhooks from Cashfree Payments. Two routes, one per account, each
 * checked with that account's secret key (Cashfree signs with it; there is
 * no separate webhook secret):
 *  - `api/payment/cashfree/webhook`: GatePass's account, customer bookings;
 *  - `api/payment/cashfree/b2b-webhook`: the main distributor's account (CASHFREE_B2B_*), seller orders.
 * Each order also carries its route as `notify_url`, so the dashboard
 * setting is a fallback. A payment is processed once; unknown orders are ignored.
 */
@Controller('payment/cashfree')
export class CashfreeWebhookController {
  private readonly log = new Logger('Cashfree');
  constructor(
    private readonly ds: DataSource,
    private readonly booking: BookingService,
    private readonly b2b: B2bService,
  ) {}

  /** GatePass's Cashfree account, also after PAYMENT_GATEWAY moves on (bookings made with Cashfree still confirm). */
  private get bookingClient(): CashfreeClient | null {
    const g = this.booking.gatewayFor('cashfree');
    return g instanceof CashfreeGateway ? g.client : null;
  }

  @Post('webhook')
  @HttpCode(200)
  @SkipGlobalRateLimit()
  webhook(@Req() req: Request & { rawBody?: Buffer }) {
    return this.handle(req, this.bookingClient, 'booking');
  }

  @Post('b2b-webhook')
  @HttpCode(200)
  @SkipGlobalRateLimit()
  b2bWebhook(@Req() req: Request & { rawBody?: Buffer }) {
    return this.handle(req, this.b2b.cashfree, 'b2b');
  }

  private async handle(req: Request & { rawBody?: Buffer }, client: CashfreeClient | null, kind: 'booking' | 'b2b') {
    const raw = req.rawBody;
    if (!raw || !client || !client.verifyWebhook(raw, req.headers)) {
      this.log.warn(`Rejected ${kind} webhook with an invalid signature`);
      throw new ApiError('UNAUTHENTICATED', 'Invalid signature');
    }
    const body = JSON.parse(raw.toString('utf8')) as CashfreeWebhook;
    const orderId = String(body.data?.order?.order_id ?? '');
    const pay = body.data?.payment;
    const cfPaymentId = pay?.cf_payment_id == null ? '' : String(pay.cf_payment_id);
    // One record per event and payment: a repeated delivery (Cashfree retries,
    // or someone replaying a captured request) is answered "duplicate".
    const id = `cashfree${kind === 'b2b' ? 'b2b' : ''}:${body.type}:${orderId}:${cfPaymentId}`;
    const inserted = await this.ds.createQueryBuilder().insert().into(PaymentEvent)
      .values({ id, type: `cashfree${kind === 'b2b' ? '_b2b' : ''}.${body.type}`, payload: body as unknown as Record<string, unknown> } as QueryDeepPartialEntity<PaymentEvent>)
      .orIgnore().returning('id').execute();
    if (!(inserted.raw as unknown[]).length) return { duplicate: true };

    const paid = body.type === 'PAYMENT_SUCCESS_WEBHOOK' && String(pay?.payment_status ?? '').toUpperCase() === 'SUCCESS';
    if (!paid || !orderId || !cfPaymentId) return { received: true };
    if ((body.data?.order?.order_currency ?? 'INR') !== 'INR') {
      this.log.error(`Webhook in ${body.data?.order?.order_currency} for ${orderId}: ignored`);
      return { received: true };
    }
    // The order amount is what we asked for (payment_amount may add a Cashfree surcharge).
    const amountPaise = Math.round(Number(body.data?.order?.order_amount) * 100);
    try {
      if (kind === 'booking') {
        await this.booking.confirmByOrderRef(orderId, cashfreePaymentId(orderId, cfPaymentId), amountPaise, 'cashfree');
      } else {
        await this.b2b.confirmGatewayPayment('cashfree', orderId, amountPaise, cfPaymentId);
      }
    } catch (e) {
      // Not handled (database hiccup): forget the event so Cashfree's retry is processed.
      await this.ds.getRepository(PaymentEvent).delete({ id }).catch(() => undefined);
      throw e;
    }
    return { received: true };
  }
}
