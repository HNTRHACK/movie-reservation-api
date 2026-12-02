import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool';
import { AppError, notFound } from '../errors';
import { id, idParam, pageQuery, paginated } from '../lib/http';
import { dateRangeShape, inLocalDays, rangeError, tz, validRange } from '../lib/time';
import { requireAuth } from '../middleware/auth';
import { createHold } from './holds';

export const showtimesRouter = Router();
export const adminShowtimesRouter = Router();

export const byDateQuery = pageQuery.extend({ date: z.iso.date().optional(), movieId: id.optional(), tz });

// Capacity and confirmed (sold) seats per showtime, for the admin listing.
const COUNTS = `
  (SELECT count(*) FROM seats se WHERE se.hall_id = s.hall_id) AS capacity,
  (SELECT count(*) FROM reservation_seats rs WHERE rs.showtime_id = s.id AND rs.status = 'confirmed') AS sold`;

// ------------------------------------------------------------------ public

/** Movies that have showtimes on a local date, each with its showtimes for that day. */
showtimesRouter.get('/', async (req, res) => {
  const q = byDateQuery.parse(req.query);
  // Default: today in the requested time zone.
  const date = q.date ?? new Intl.DateTimeFormat('en-CA', { timeZone: q.tz }).format(new Date());

  const result = await paginated(
    `WITH st AS (
       SELECT s.id, s.movie_id, s.hall_id, h.name AS hall_name, s.starts_at, s.ends_at, s.base_price,
              (SELECT count(*) FROM seats se WHERE se.hall_id = s.hall_id) AS capacity,
              (SELECT count(*) FROM blocked_seats b WHERE b.showtime_id = s.id) AS blocked
       FROM showtimes s JOIN halls h ON h.id = s.hall_id
       WHERE s.status = 'scheduled'
         AND ${inLocalDays('s.starts_at', '$1', '$1', '$2')}
         AND ($3::int IS NULL OR s.movie_id = $3)
     )
     SELECT m.id, m.title, m.poster_url AS "posterUrl", m.duration_minutes AS "durationMinutes", m.rating,
            json_agg(json_build_object(
              'id', st.id, 'hallId', st.hall_id, 'hallName', st.hall_name,
              'startsAt', st.starts_at, 'endsAt', st.ends_at, 'basePrice', st.base_price,
              'capacity', st.capacity, 'availableSeats', st.capacity - st.blocked,
              'bookable', st.starts_at > now()
            ) ORDER BY st.starts_at, st.id) AS showtimes
     FROM st JOIN movies m ON m.id = st.movie_id AND m.deleted_at IS NULL
     GROUP BY m.id
     ORDER BY min(st.starts_at), m.id`,
    [date, q.tz, q.movieId ?? null],
    q,
  );
  res.json({ date, timeZone: q.tz, ...result });
});

/** Hold seats during checkout (see routes/holds.ts). */
showtimesRouter.post('/:id/holds', requireAuth, createHold);

/** Full seat map for a showtime: every seat in the hall with availability and its price. */
showtimesRouter.get('/:id/seats', async (req, res) => {
  const { id: showtimeId } = idParam.parse(req.params);
  const { rows } = await pool.query(
    `SELECT s.id, s.starts_at AS "startsAt", s.ends_at AS "endsAt", s.base_price AS "basePrice",
            s.starts_at > now() AS bookable, s.movie_id AS "movieId", m.title AS "movieTitle",
            s.hall_id AS "hallId", h.name AS "hallName"
     FROM showtimes s JOIN movies m ON m.id = s.movie_id JOIN halls h ON h.id = s.hall_id
     WHERE s.id = $1 AND s.status = 'scheduled' AND m.deleted_at IS NULL`,
    [showtimeId],
  );
  if (!rows[0]) throw notFound('Showtime');
  const { rows: seats } = await pool.query(
    `SELECT se.id, se.row_label AS "row", se.seat_number AS "number", se.seat_type AS "type",
            round(s.base_price * seat_multiplier(se.seat_type), 2) AS price,
            coalesce(b.reason, 'available') AS status   -- available | taken | held
     FROM showtimes s
     JOIN seats se ON se.hall_id = s.hall_id
     LEFT JOIN blocked_seats b ON b.showtime_id = s.id AND b.seat_id = se.id
     WHERE s.id = $1
     ORDER BY se.row_label, se.seat_number`,
    [showtimeId],
  );
  const available = seats.filter((s) => s.status === 'available').length;
  res.json({ showtime: rows[0], capacity: seats.length, availableSeats: available, seats });
});

// ------------------------------------------------------------------ admin
const ADMIN_SELECT = `
  SELECT s.id, s.movie_id AS "movieId", m.title AS "movieTitle", s.hall_id AS "hallId", h.name AS "hallName",
         s.starts_at AS "startsAt", s.ends_at AS "endsAt", s.base_price AS "basePrice", s.status,
         s.created_at AS "createdAt", ${COUNTS.replace('AS sold', 'AS "seatsSold"')}
  FROM showtimes s JOIN movies m ON m.id = s.movie_id JOIN halls h ON h.id = s.hall_id`;

const startsAt = z.iso
  .datetime({ offset: true })
  .transform((s) => new Date(s))
  .refine((d) => d.getTime() > Date.now(), 'startsAt must be in the future');
export const createBody = z.object({
  movieId: id,
  hallId: id,
  startsAt,
  basePrice: z.number().min(0).max(100_000).multipleOf(0.01),
});
export const updateBody = createBody.partial().refine((b) => Object.keys(b).length > 0, 'Provide at least one field');

async function getShowtime(showtimeId: number) {
  const { rows } = await pool.query(`${ADMIN_SELECT} WHERE s.id = $1`, [showtimeId]);
  if (!rows[0]) throw notFound('Showtime');
  return rows[0];
}

/** Turns an exclusion-constraint violation into a 409 that names the clashing showtimes. */
async function explainOverlap(
  err: { code?: string },
  hallId: number,
  movieId: number,
  start: Date,
  excludeId = 0,
): Promise<never> {
  if (err.code !== '23P01') throw err;
  const { rows } = await pool.query(
    `SELECT s.id, s.movie_id AS "movieId", s.starts_at AS "startsAt", s.ends_at AS "endsAt"
     FROM showtimes s, movies m
     WHERE m.id = $2 AND s.hall_id = $1 AND s.status <> 'cancelled' AND s.id <> $4
       AND tstzrange(s.starts_at, s.ends_at) && tstzrange($3::timestamptz, $3::timestamptz + make_interval(mins => m.duration_minutes + 15))
     ORDER BY s.starts_at`,
    [hallId, movieId, start, excludeId],
  );
  throw new AppError(409, 'SHOWTIME_OVERLAP', 'Hall is already booked for an overlapping showtime', {
    conflicts: rows,
  });
}

export const adminShowtimesQuery = pageQuery
  .extend({
    ...dateRangeShape,
    movieId: id.optional(),
    hallId: id.optional(),
    status: z.enum(['scheduled', 'cancelled']).optional(),
  })
  .refine(validRange, rangeError);

adminShowtimesRouter.get('/', async (req, res) => {
  const q = adminShowtimesQuery.parse(req.query);
  res.json(
    await paginated(
      `${ADMIN_SELECT}
       WHERE ${inLocalDays('s.starts_at', '$1', '$2', '$3')}
         AND ($4::int IS NULL OR s.movie_id = $4) AND ($5::int IS NULL OR s.hall_id = $5)
         AND ($6::showtime_status IS NULL OR s.status = $6)
       ORDER BY s.starts_at, s.id`,
      [q.from ?? null, q.to ?? null, q.tz, q.movieId ?? null, q.hallId ?? null, q.status ?? null],
      q,
    ),
  );
});

adminShowtimesRouter.get('/:id', async (req, res) => {
  res.json({ showtime: await getShowtime(idParam.parse(req.params).id) });
});

// ends_at is computed by a trigger from the movie's duration + 15 min; overlaps fail the EXCLUDE constraint.
adminShowtimesRouter.post('/', async (req, res) => {
  const b = createBody.parse(req.body);
  const { rows } = await pool
    .query(
      `INSERT INTO showtimes (movie_id, hall_id, starts_at, ends_at, base_price)
       VALUES ($1, $2, $3, $3, $4) RETURNING id`,
      [b.movieId, b.hallId, b.startsAt, b.basePrice],
    )
    .catch((err) => explainOverlap(err, b.hallId, b.movieId, b.startsAt));
  res.status(201).json({ showtime: await getShowtime(rows[0].id) });
});

adminShowtimesRouter.patch('/:id', async (req, res) => {
  const { id: showtimeId } = idParam.parse(req.params);
  const b = updateBody.parse(req.body);
  await withTransaction(async (c) => {
    const { rows } = await c.query(`SELECT * FROM showtimes WHERE id = $1 FOR UPDATE`, [showtimeId]);
    const cur = rows[0];
    if (!cur) throw notFound('Showtime');
    if (cur.status === 'cancelled') throw new AppError(409, 'SHOWTIME_CANCELLED', 'Showtime is cancelled');
    if (cur.starts_at <= new Date()) throw new AppError(409, 'SHOWTIME_STARTED', 'Showtime has already started');
    const next = {
      movieId: b.movieId ?? cur.movie_id,
      hallId: b.hallId ?? cur.hall_id,
      startsAt: b.startsAt ?? cur.starts_at,
      basePrice: b.basePrice ?? cur.base_price,
    };
    // The trigger refuses hall/movie changes once seats are sold (409); base price changes never touch price_paid.
    await c
      .query(`UPDATE showtimes SET movie_id = $2, hall_id = $3, starts_at = $4, base_price = $5 WHERE id = $1`, [
        showtimeId,
        next.movieId,
        next.hallId,
        next.startsAt,
        next.basePrice,
      ])
      .catch((err) => explainOverlap(err, next.hallId, next.movieId, next.startsAt, showtimeId));
  });
  res.json({ showtime: await getShowtime(showtimeId) });
});

/** "Delete" cancels the showtime (keeps history, frees the hall slot). Blocked while seats are sold. */
adminShowtimesRouter.delete('/:id', async (req, res) => {
  const { id: showtimeId } = idParam.parse(req.params);
  await withTransaction(async (c) => {
    // Same row lock as reservations, so a booking can't land between this check and the update.
    const { rows } = await c.query(`SELECT status FROM showtimes WHERE id = $1 FOR UPDATE`, [showtimeId]);
    if (!rows[0] || rows[0].status === 'cancelled') throw notFound('Showtime');
    const sold = await c.query(
      `SELECT count(*) AS n FROM reservation_seats WHERE showtime_id = $1 AND status IN ('confirmed', 'pending_payment')`,
      [showtimeId],
    );
    if (sold.rows[0].n > 0) {
      throw new AppError(409, 'SHOWTIME_HAS_RESERVATIONS', 'Showtime has confirmed reservations', {
        confirmedSeats: sold.rows[0].n,
      });
    }
    await c.query(`UPDATE showtimes SET status = 'cancelled' WHERE id = $1`, [showtimeId]);
  });
  res.status(204).end();
});
