import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AppError, notFound } from '../errors';
import { id } from '../lib/http';

export const seatIdList = z
  .array(id)
  .min(1, 'Select at least one seat')
  .max(10, 'At most 10 seats at a time')
  .refine((ids) => new Set(ids).size === ids.length, 'seatIds must not contain duplicates');

/**
 * Locks the showtime row (FOR UPDATE) and checks it can be booked. Every booking and hold takes this
 * lock first, so for one showtime they run one at a time and each sees the others' committed seats.
 */
export async function lockBookableShowtime(c: PoolClient, showtimeId: number) {
  const { rows } = await c.query(
    `SELECT s.hall_id, s.status, m.deleted_at IS NOT NULL AS movie_deleted, s.starts_at <= now() AS started
     FROM showtimes s JOIN movies m ON m.id = s.movie_id
     WHERE s.id = $1 FOR UPDATE OF s`,
    [showtimeId],
  );
  const show = rows[0];
  if (!show) throw notFound('Showtime');
  if (show.status !== 'scheduled' || show.movie_deleted) {
    throw new AppError(409, 'SHOWTIME_CANCELLED', 'Showtime is cancelled');
  }
  if (show.started) throw new AppError(409, 'SHOWTIME_STARTED', 'Showtime has already started');
  return show as { hall_id: number };
}

/** 400 if any seat is not in the hall; 409 (SEATS_TAKEN or SEATS_HELD, listing them) if any is blocked. */
export async function assertSeatsFree(c: PoolClient, showtimeId: number, hallId: number, seatIds: number[]) {
  const { rows: valid } = await c.query(`SELECT id FROM seats WHERE id = ANY($1::int[]) AND hall_id = $2`, [
    seatIds,
    hallId,
  ]);
  if (valid.length !== seatIds.length) {
    const ok = new Set(valid.map((r) => r.id));
    throw new AppError(400, 'INVALID_SEATS', "Some seats do not belong to this showtime's hall", {
      seatIds: seatIds.filter((s) => !ok.has(s)),
    });
  }

  const { rows: blocked } = await c.query(
    `SELECT se.id, se.row_label AS "row", se.seat_number AS "number", b.reason
     FROM blocked_seats b JOIN seats se ON se.id = b.seat_id
     WHERE b.showtime_id = $1 AND b.seat_id = ANY($2::int[])
     ORDER BY se.row_label, se.seat_number`,
    [showtimeId, seatIds],
  );
  if (!blocked.length) return;
  const seats = blocked.map(({ reason: _r, ...s }) => s);
  if (blocked.some((b) => b.reason === 'taken')) {
    throw new AppError(409, 'SEATS_TAKEN', 'Some seats are already taken', { seats });
  }
  throw new AppError(409, 'SEATS_HELD', 'Some seats are held by another checkout', { seats });
}
