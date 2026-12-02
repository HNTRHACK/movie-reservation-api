import { randomUUID } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { pool, withTransaction } from '../db/pool';
import { AppError, notFound } from '../errors';
import { idParam } from '../lib/http';
import { requireAuth } from '../middleware/auth';
import { assertSeatsFree, lockBookableShowtime, seatIdList } from '../services/seats';

export const holdsRouter = Router();
holdsRouter.use(requireAuth);

export const holdBody = z.object({ seatIds: seatIdList });
export const holdIdParam = z.object({ id: z.uuid() });

/**
 * POST /showtimes/:id/holds { seatIds } — holds seats for HOLD_TTL_SECONDS while the user checks out.
 * Same locking as bookings; the seat_holds EXCLUDE constraint and trigger enforce it in the database.
 */
export const createHold: RequestHandler = async (req, res) => {
  const { id: showtimeId } = idParam.parse(req.params);
  const { seatIds } = holdBody.parse(req.body);
  const holdId = randomUUID();

  const { rows } = await withTransaction(async (c) => {
    const show = await lockBookableShowtime(c, showtimeId);
    await assertSeatsFree(c, showtimeId, show.hall_id, seatIds);
    return c
      .query(
        `INSERT INTO seat_holds (hold_id, user_id, showtime_id, seat_id, held_at, expires_at)
         SELECT $1, $2, $3, unnest($4::int[]), now(), now() + make_interval(secs => $5)
         RETURNING seat_id, expires_at`,
        [holdId, req.user!.id, showtimeId, seatIds, config.HOLD_TTL_SECONDS],
      )
      .catch((err) => {
        if (err.code === '23P01') throw new AppError(409, 'SEATS_HELD', 'Some seats are held by another checkout');
        throw err;
      });
  });

  res.status(201).json({
    holdId,
    showtimeId,
    seatIds: rows.map((r) => r.seat_id).sort((a, b) => a - b),
    expiresAt: rows[0].expires_at,
  });
};

/** Release your own hold early. */
holdsRouter.delete('/:id', async (req, res) => {
  const { id: holdId } = holdIdParam.parse(req.params);
  const { rows } = await pool.query(`SELECT user_id FROM seat_holds WHERE hold_id = $1 LIMIT 1`, [holdId]);
  if (!rows[0]) throw notFound('Hold');
  if (rows[0].user_id !== req.user!.id) throw new AppError(403, 'FORBIDDEN', 'This hold belongs to another user');
  await pool.query(`DELETE FROM seat_holds WHERE hold_id = $1`, [holdId]);
  res.status(204).end();
});
