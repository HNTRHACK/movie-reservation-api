import { randomUUID } from 'node:crypto';
import { config } from '../config';
import type { ChargeRequest, PaymentProvider, RefundRequest } from './provider';

export type { PaymentProvider } from './provider';

/**
 * Test double: always captures, except amounts whose paise end in 13 (e.g. 100.13), which are
 * declined, so the failure path can be exercised end to end. Refunds always succeed.
 */
export class MockProvider implements PaymentProvider {
  readonly name = 'mock';

  async charge(req: ChargeRequest) {
    if (Math.round(req.amount * 100) % 100 === 13) {
      return { status: 'failed' as const, providerRef: `mock_ch_${randomUUID()}`, reason: 'Card declined (mock: amount ends in .13)' };
    }
    return { status: 'captured' as const, providerRef: `mock_ch_${randomUUID()}` };
  }

  async refund(_req: RefundRequest) {
    return { status: 'succeeded' as const, providerRef: `mock_rf_${randomUUID()}` };
  }
}

const providers: Record<string, () => PaymentProvider> = {
  mock: () => new MockProvider(),
  // razorpay: () => new RazorpayProvider(config.RAZORPAY_KEY_ID, config.RAZORPAY_KEY_SECRET),
};

let current: PaymentProvider | undefined;

/** The configured provider (PAYMENT_PROVIDER). Tests can swap it with setPaymentProvider(). */
export function paymentProvider(): PaymentProvider {
  current ??= providers[config.PAYMENT_PROVIDER]();
  return current;
}

export function setPaymentProvider(p: PaymentProvider | undefined) {
  current = p;
}
