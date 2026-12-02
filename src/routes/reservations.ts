import { Router } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { config } from '../config';
import { pool, withTransaction } from '../db/pool';
import { AppError, notFound } from '../errors';
import { id, idParam, pageQuery, paginated } from '../lib/http';
import { requireAuth } from '../middleware/auth';
import { idempotent } from '../middleware/idempotency';
import { payReservation, processRefund } from '../services/payments';
import { assertSeatsFree, lockBookableShowtime, seatIdList } from '../services/seats';

export const reservationsRouter = Router();
reservationsRouter.use(requireAuth);

/** One reservation with its showtime, seats, latest payment and refund. Shared with the admin listing. */
export const RESERVATION_SELECT = `
  SELECT r.id, r.user_id AS "userId", r.status, r.total_amount AS "totalAmount",
         r.created_at AS "createdAt", r.payment_due_at AS "paymentDueAt", r.cancelled_at AS "cancelledAt",
         json_build_object(
           'id', s.id, 'startsAt', s.starts_at, 'endsAt', s.ends_at,
           'movieId', m.id, 'movieTitle', m.title, 'hallId', h.id, 'hallName', h.name) AS showtime,
         (SELECT json_agg(json_build_object(
                   'seatId', se.id, 'row', se.row_label, 'number', se.seat_number, 'type', se.seat_type,
                   'pricePaid', rs.price_paid, 'status', rs.status) ORDER BY se.row_label, se.seat_number)
          FROM reservation_seats rs JOIN seats se ON se.id = rs.seat_id
          WHERE rs.reservation_id = r.id) AS seats,
         (SELECT json_build_object('id', p.id, 'status', p.status, 'amount', p.amount, 'currency', p.currency,
                                   'provider', p.provider, 'providerRef', p.provider_ref,
                                   'failureReason', p.failure_reason, 'createdAt', p.created_at)
          FROM payments p WHERE p.reservation_id = r.id ORDER BY p.id DESC LIMIT 1) AS payment,
         (SELECT json_build_object('id', f.id, 'status', f.status, 'amount', f.amount,
                                   'providerRef', f.provider_ref, 'createdAt', f.created_at)
          FROM refunds f WHERE f.reservation_id = r.id ORDER BY f.id DESC LIMIT 1) AS refund
  FROM reservations r
  JOIN showtimes s ON s.id = r.showtime_id
  JOIN movies m ON m.id = s.movie_id
  JOIN halls h ON h.id = s.hall_id`;

async function getReservation(reservationId: number) {
  const { rows } = await pool.query(`${RESERVATION_SELECT} WHERE r.id = $1`, [reservationId]);
  return rows[0];
}

export const fromHold = z.strictObject({ holdId: z.uuid() });
export const direct = z.object({ showtimeId: id, seatIds: seatIdList });
export const myReservationsQuery = pageQuery.extend({ scope: z.enum(['upcoming', 'past', 'all']).default('all') });
export const payBody = z.object({ paymentMethodToken: z.string().min(1).max(500).optional() });
// Picks the schema by shape so validation errors name the fields of the flow the client meant.
const reserveBody = {
  parse: (b: unknown): z.infer<typeof fromHold> | z.infer<typeof direct> =>
    b && typeof b === 'object' && 'holdId' in b ? fromHold.parse(b) : direct.parse(b),
};

/**
 * Turns an active hold into seat ids for its owner, deleting the hold so the seats can be booked.
 * Must run after the showtime lock is taken.
 */
async function consumeHold(c: PoolClient, holdId: string, userId: number) {
  const { rows } = await c.query(
    `SELECT seat_id, user_id, expires_at > now() AS active FROM seat_holds WHERE hold_id = $1 ORDER BY seat_id FOR UPDATE`,
    [holdId],
  );
  if (!rows.length) throw notFound('Hold');
  if (rows[0].user_id !== userId) throw new AppError(403, 'FORBIDDEN', 'This hold belongs to another user');
  if (!rows[0].active) throw new AppError(409, 'HOLD_EXPIRED', 'The hold has expired; hold the seats again');
  await c.query(`DELETE FROM seat_holds WHERE hold_id = $1`, [holdId]);
  return rows.map((r) => r.seat_id as number);
}

/**
 * Reserve seats (rule 1), either directly ({ showtimeId, seatIds }) or from your own hold ({ holdId }).
 * The reservation starts as pending_payment: its seats are blocked until it is paid
 * (POST /reservations/:id/pay) or its payment window (PAYMENT_TTL_SECONDS) closes.
 *
 * The showtime row is locked FOR UPDATE, so concurrent bookings and holds for the same showtime run one
 * after another and each sees the seats the previous one committed. If two requests race for a seat,
 * the second gets 409 listing the seats. The partial unique index on (showtime_id, seat_id) and the
 * reservation_seats trigger (which refuses held seats) back this up in the database.
 * A seat under an active hold can only be booked through that hold.
 */
reservationsRouter.post('/', idempotent, async (req, res) => {
  const body = reserveBody.parse(req.body);
  const userId = req.user!.id;

  const reservationId = await withTransaction(async (c) => {
    let showtimeId: number;
    let seatIds: number[];
    if ('holdId' in body) {
      const { rows } = await c.query(`SELECT showtime_id FROM seat_holds WHERE hold_id = $1 LIMIT 1`, [body.holdId]);
      if (!rows[0]) throw notFound('Hold');
      showtimeId = rows[0].showtime_id;
      await lockBookableShowtime(c, showtimeId); // lock order: showtime first, then hold rows
      seatIds = await consumeHold(c, body.holdId, userId);
    } else {
      ({ showtimeId, seatIds } = body);
      const show = await lockBookableShowtime(c, showtimeId);
      await assertSeatsFree(c, showtimeId, show.hall_id, seatIds);
    }

    const { rows: r } = await c.query(
      `INSERT INTO reservations (user_id, showtime_id, status, payment_due_at)
       VALUES ($1, $2, 'pending_payment', now() + make_interval(secs => $3)) RETURNING id`,
      [userId, showtimeId, config.PAYMENT_TTL_SECONDS],
    );
    // price_paid is filled in by the reservation_seats trigger (base price x seat-type multiplier).
    await c
      .query(
        `INSERT INTO reservation_seats (reservation_id, showtime_id, seat_id) SELECT $1, $2, unnest($3::int[])`,
        [r[0].id, showtimeId, seatIds],
      )
      .catch((err) => {
        if (err.code === '23505' && err.constraint === 'reservation_seats_no_double_booking') {
          throw new AppError(409, 'SEATS_TAKEN', 'Some seats are already taken');
        }
        throw err;
      });
    await c.query(
      `UPDATE reservations SET total_amount = (SELECT sum(price_paid) FROM reservation_seats WHERE reservation_id = $1)
       WHERE id = $1`,
      [r[0].id],
    );
    return r[0].id as number;
  });

  res.status(201).json({ reservation: await getReservation(reservationId) });
});

reservationsRouter.get('/me', async (req, res) => {
  const q = myReservationsQuery.parse(req.query);
  const where = { upcoming: 's.starts_at > now()', past: 's.starts_at <= now()', all: 'true' }[q.scope];
  const order = q.scope === 'upcoming' ? 's.starts_at ASC' : 's.starts_at DESC';
  res.json(
    await paginated(`${RESERVATION_SELECT} WHERE r.user_id = $1 AND ${where} ORDER BY ${order}, r.id`, [req.user!.id], q),
  );
});

reservationsRouter.get('/:id', async (req, res) => {
  const reservation = await getReservation(idParam.parse(req.params).id);
  if (!reservation) throw notFound('Reservation');
  if (reservation.userId !== req.user!.id) throw new AppError(403, 'FORBIDDEN', 'Not your reservation');
  res.json({ reservation });
});

/** Pay for your pending reservation: 200 when captured, 402 PAYMENT_FAILED when declined (seats freed). */
reservationsRouter.post('/:id/pay', idempotent, async (req, res) => {
  const { id: reservationId } = idParam.parse(req.params);
  const { paymentMethodToken } = payBody.parse(req.body ?? {});
  const result = await payReservation(req.user!.id, reservationId, paymentMethodToken);
  const reservation = await getReservation(reservationId);
  if (result.status === 'failed') {
    throw new AppError(402, 'PAYMENT_FAILED', result.reason, { reservation });
  }
  res.json({ reservation });
});

/**
 * Cancel your own reservation before the showtime starts (rule 4). Seats are freed by a trigger.
 * If it was paid, a refund is recorded in the same transaction and then sent to the provider.
 */
reservationsRouter.delete('/:id', async (req, res) => {
  const { id: reservationId } = idParam.parse(req.params);
  const refundId = await withTransaction(async (c) => {
    const { rows } = await c.query(
      `SELECT r.user_id, r.status, s.starts_at <= now() AS started
       FROM reservations r JOIN showtimes s ON s.id = r.showtime_id
       WHERE r.id = $1 FOR UPDATE OF r`,
      [reservationId],
    );
    const r = rows[0];
    if (!r) throw notFound('Reservation');
    if (r.user_id !== req.user!.id) throw new AppError(403, 'FORBIDDEN', 'You can only cancel your own reservations');
    if (r.status === 'cancelled') throw new AppError(409, 'ALREADY_CANCELLED', 'Reservation is already cancelled');
    if (!['confirmed', 'pending_payment'].includes(r.status)) {
      throw new AppError(409, 'RESERVATION_NOT_CANCELLABLE', `Reservation is ${r.status}`);
    }
    if (r.started) throw new AppError(409, 'SHOWTIME_STARTED', 'Cannot cancel after the showtime has started');
    // A payment still in flight would be captured for a cancelled booking; make the client wait for it.
    const inFlight = await c.query(`SELECT 1 FROM payments WHERE reservation_id = $1 AND status = 'pending'`, [
      reservationId,
    ]);
    if (inFlight.rowCount) throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'A payment is in progress; try again shortly');

    // Refund first, so the cancellation email queued by the status trigger can mention it.
    const { rows: refund } = await c.query(
      `INSERT INTO refunds (payment_id, reservation_id, amount)
       SELECT id, reservation_id, amount FROM payments WHERE reservation_id = $1 AND status = 'captured'
       RETURNING id`,
      [reservationId],
    );
    await c.query(`UPDATE reservations SET status = 'cancelled' WHERE id = $1`, [reservationId]);
    return refund[0]?.id as number | undefined;
  });
  if (refundId) await processRefund(refundId);
  res.json({ reservation: await getReservation(reservationId) });
});
