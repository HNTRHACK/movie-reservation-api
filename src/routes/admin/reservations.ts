import { Router } from 'express';
import { z } from 'zod';
import { id, pageQuery, paginated } from '../../lib/http';
import { dateRangeShape, inLocalDays, rangeError, validRange } from '../../lib/time';
import { RESERVATION_SELECT } from '../reservations';

export const adminReservationsRouter = Router();

const WITH_USER = RESERVATION_SELECT.replace(
  'FROM reservations r',
  `, json_build_object('id', u.id, 'name', u.name, 'email', u.email) AS "user"
  FROM reservations r JOIN users u ON u.id = r.user_id`,
);

export const adminReservationsQuery = pageQuery
  .extend({
    ...dateRangeShape,
    showtimeId: id.optional(),
    movieId: id.optional(),
    userId: id.optional(),
    status: z.enum(['pending_payment', 'confirmed', 'cancelled', 'expired', 'failed']).optional(),
  })
  .refine(validRange, rangeError);

/** All reservations, filterable. from/to are local dates applied to the showtime's start time. */
adminReservationsRouter.get('/', async (req, res) => {
  const q = adminReservationsQuery.parse(req.query);
  res.json(
    await paginated(
      `${WITH_USER}
       WHERE ${inLocalDays('s.starts_at', '$1', '$2', '$3')}
         AND ($4::int IS NULL OR s.id = $4)
         AND ($5::int IS NULL OR m.id = $5)
         AND ($6::int IS NULL OR r.user_id = $6)
         AND ($7::reservation_status IS NULL OR r.status = $7)
       ORDER BY s.starts_at DESC, r.id DESC`,
      [q.from ?? null, q.to ?? null, q.tz, q.showtimeId ?? null, q.movieId ?? null, q.userId ?? null, q.status ?? null],
      q,
    ),
  );
});
