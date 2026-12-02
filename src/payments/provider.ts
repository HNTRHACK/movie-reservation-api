/**
 * What the booking code needs from a payment gateway. A real gateway (Razorpay, Stripe test mode)
 * is added by implementing this interface and registering it in ./index.ts; nothing else changes.
 *
 * Amounts are in major units (rupees) as plain numbers with 2 decimals; implementations convert
 * to the gateway's minor units. `idempotencyKey` is stable per attempt, so a retried call can't
 * charge or refund twice at the gateway either (Stripe and Razorpay both accept one).
 */
export interface PaymentProvider {
  readonly name: string;
  charge(req: ChargeRequest): Promise<ChargeResult>;
  refund(req: RefundRequest): Promise<RefundResult>;
}

export interface ChargeRequest {
  amount: number;
  currency: string;
  /** Our payment id, also used as the gateway idempotency key. */
  idempotencyKey: string;
  /** Opaque token from the gateway's client SDK (card/UPI), when the gateway needs one. */
  paymentMethodToken?: string;
  metadata: { reservationId: number; userId: number };
}

export type ChargeResult =
  | { status: 'captured'; providerRef: string }
  | { status: 'failed'; providerRef: string | null; reason: string };

export interface RefundRequest {
  /** providerRef of the captured charge. */
  chargeRef: string;
  amount: number;
  currency: string;
  idempotencyKey: string;
}

export type RefundResult =
  | { status: 'succeeded'; providerRef: string }
  | { status: 'failed'; providerRef: string | null; reason: string };
