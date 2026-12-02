import { config } from '../config';
import { pool, withTransaction } from '../db/pool';
import { AppError, notFound } from '../errors';
import { logger } from '../logger';
import { paymentProvider } from '../payments';

/**
 * Pays a pending_payment reservation. Three steps, so no DB transaction or row lock is held while
 * waiting on the payment gateway:
 *   1. In a transaction: check the reservation and insert a `pending` payment. The partial unique
 *      index payments_one_active_per_reservation makes a second concurrent attempt fail here.
 *   2. Call the provider.
 *   3. In a transaction: record the outcome and move the reservation to confirmed or failed.
 * Returns the outcome; the caller maps `failed` to 402.
 */
export async function payReservation(userId: number, reservationId: number, paymentMethodToken?: string) {
  const claim = await withTransaction(async (c) => {
    const { rows } = await c.query(
      `SELECT user_id, status, total_amount, payment_due_at <= now() AS overdue FROM reservations WHERE id = $1 FOR UPDATE`,
      [reservationId],
    );
    const r = rows[0];
    if (!r) throw notFound('Reservation');
    if (r.user_id !== userId) throw new AppError(403, 'FORBIDDEN', 'You can only pay for your own reservations');
    if (r.status === 'confirmed') throw new AppError(409, 'ALREADY_PAID', 'Reservation is already paid');
    if (r.status !== 'pending_payment') {
      throw new AppError(409, 'RESERVATION_NOT_PAYABLE', `Reservation is ${r.status}`);
    }
    if (r.overdue) return { overdue: true as const };
    const { rows: p } = await c
      .query(
        `INSERT INTO payments (reservation_id, amount, currency, provider) VALUES ($1, $2, $3, $4) RETURNING id`,
        [reservationId, r.total_amount, config.CURRENCY, paymentProvider().name],
      )
      .catch((err) => {
        if (err.code === '23505') {
          throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'A payment for this reservation is already in progress');
        }
        throw err;
      });
    return { overdue: false as const, paymentId: p[0].id as number, amount: r.total_amount as number };
  });

  if (claim.overdue) {
    // Committed separately: the error below must not roll the expiry back.
    await pool.query(`SELECT expire_stale_reservations(showtime_id) FROM reservations WHERE id = $1`, [reservationId]);
    throw new AppError(409, 'RESERVATION_EXPIRED', 'The payment window has closed; the seats were released');
  }

  let result;
  try {
    result = await paymentProvider().charge({
      amount: claim.amount,
      currency: config.CURRENCY,
      idempotencyKey: `payment-${claim.paymentId}`,
      paymentMethodToken,
      metadata: { reservationId, userId },
    });
  } catch (err) {
    // Unknown outcome (e.g. a timeout): the charge may or may not have happened, so the payment stays
    // `pending` and the seats stay blocked. The sweeper fails it after PENDING_PAYMENT_TIMEOUT.
    // shortcut: no reconciliation with the gateway; a real provider needs a webhook or status poll here.
    logger.error({ err, reservationId }, 'payment provider error');
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'The payment provider did not respond; try again shortly');
  }

  await withTransaction(async (c) => {
    await c.query(
      `UPDATE payments SET status = $2, provider_ref = $3, failure_reason = $4, updated_at = now() WHERE id = $1`,
      [claim.paymentId, result.status, result.providerRef, result.status === 'failed' ? result.reason : null],
    );
    await c.query(`UPDATE reservations SET status = $2 WHERE id = $1`, [
      reservationId,
      result.status === 'captured' ? 'confirmed' : 'failed',
    ]);
  });
  return result;
}

/**
 * Called after a paid reservation was cancelled (in the same transaction that recorded a pending
 * refund). Asks the provider to refund and records the outcome. A failed refund stays recorded
 * as `failed` for manual follow-up; the cancellation itself stands.
 */
export async function processRefund(refundId: number) {
  const { rows } = await pool.query(
    `SELECT f.amount, p.provider_ref FROM refunds f JOIN payments p ON p.id = f.payment_id WHERE f.id = $1`,
    [refundId],
  );
  let result;
  try {
    result = await paymentProvider().refund({
      chargeRef: rows[0].provider_ref,
      amount: rows[0].amount,
      currency: config.CURRENCY,
      idempotencyKey: `refund-${refundId}`,
    });
  } catch (err) {
    logger.error({ err, refundId }, 'refund provider error');
    result = { status: 'failed' as const, providerRef: null, reason: 'Provider error' };
  }
  await pool.query(
    `UPDATE refunds SET status = $2, provider_ref = $3, failure_reason = $4, updated_at = now() WHERE id = $1`,
    [refundId, result.status, result.providerRef, result.status === 'failed' ? result.reason : null],
  );
}
