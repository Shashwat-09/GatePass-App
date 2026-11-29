import { CASHFREE_MIN_EXPIRY_MS, cashfreeExpiry } from '../../src/payments/gateway';

describe('cashfreeExpiry (order_expiry_time)', () => {
  const now = Date.parse('2026-11-30T10:00:00Z');

  it('closes the order when the hold ends, in ISO 8601 UTC without milliseconds', () => {
    expect(cashfreeExpiry(new Date('2026-11-30T10:30:00.123Z'), now)).toBe('2026-11-30T10:30:00Z');
  });

  it('never asks for less than Cashfree’s 5-minute minimum (plus a minute for clock drift)', () => {
    const t = Date.parse(cashfreeExpiry(new Date(now + 60_000), now));
    expect(t - now).toBe(CASHFREE_MIN_EXPIRY_MS + 60_000);
    expect(Date.parse(cashfreeExpiry(new Date(now - 3_600_000), now)) - now).toBeGreaterThanOrEqual(CASHFREE_MIN_EXPIRY_MS);
  });
});
