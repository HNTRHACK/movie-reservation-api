import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { pageQuery, paginated } from '../../lib/http';
import { dateRangeShape, inLocalDays, rangeError, validRange } from '../../lib/time';

/*
 * Reporting. All aggregation happens in SQL. Every report filters by the SHOWTIME's start time
 * (screening date) in local days.
 *   revenue = captured payments - succeeded refunds   (money actually kept)
 *   tickets = confirmed seats
 * Query placeholders: $1 = from, $2 = to, $3 = tz.
 */
export const adminReportsRouter = Router();

export const revenueQuery = z
  .object({ ...dateRangeShape, groupBy: z.enum(['day', 'movie', 'hall']).default('day') })
  .refine(validRange, rangeError);
export const occupancyQuery = pageQuery.extend(dateRangeShape).refine(validRange, rangeError);
export const topMoviesQuery = z
  .object({ ...dateRangeShape, limit: z.coerce.number().int().min(1).max(100).default(10) })
  .refine(validRange, rangeError);

const meta = (q: { from?: string; to?: string; tz: string }) => ({
  from: q.from ?? null,
  to: q.to ?? null,
  timeZone: q.tz,
});

// Per reservation for showtimes in range: confirmed tickets, money captured and money refunded.
// Only confirmed or cancelled reservations can have captured payments.
const MONEY_CTE = `
  money AS (
    SELECT r.id AS reservation_id, s.id AS showtime_id, s.starts_at, s.movie_id, s.hall_id,
           (SELECT count(*) FROM reservation_seats rs
             WHERE rs.reservation_id = r.id AND rs.status = 'confirmed') AS tickets,
           coalesce((SELECT sum(p.amount) FROM payments p
                     WHERE p.reservation_id = r.id AND p.status = 'captured'), 0) AS gross,
           coalesce((SELECT sum(f.amount) FROM refunds f
                     WHERE f.reservation_id = r.id AND f.status = 'succeeded'), 0) AS refunded
    FROM reservations r JOIN showtimes s ON s.id = r.showtime_id
    WHERE r.status IN ('confirmed', 'cancelled') AND ${inLocalDays('s.starts_at', '$1', '$2', '$3')}
  )`;

const GROUPS = {
  day: {
    key: `(money.starts_at AT TIME ZONE $3::text)::date`,
    label: `(money.starts_at AT TIME ZONE $3::text)::date::text`,
    join: '',
    order: 'key',
  },
  movie: { key: 'm.id', label: 'm.title', join: 'JOIN movies m ON m.id = money.movie_id', order: 'revenue DESC, key' },
  hall: { key: 'h.id', label: 'h.name', join: 'JOIN halls h ON h.id = money.hall_id', order: 'revenue DESC, key' },
} as const;

/**
 * Revenue grouped by day, movie or hall: gross captured, refunds, net revenue, each group's share of
 * the net total, its rank by net revenue and a running total (in the row order returned).
 */
adminReportsRouter.get('/revenue', async (req, res) => {
  const q = revenueQuery.parse(req.query);
  const g = GROUPS[q.groupBy];
  const { rows } = await pool.query(
    `WITH ${MONEY_CTE},
     counted AS (SELECT * FROM money WHERE tickets > 0 OR gross > 0),
     grouped AS (
       SELECT ${g.key} AS key, ${g.label} AS label,
              sum(tickets) AS tickets, count(*) FILTER (WHERE tickets > 0) AS reservations,
              sum(gross) AS "grossRevenue", sum(refunded) AS refunds, sum(gross - refunded) AS revenue
       FROM counted AS money ${g.join}
       GROUP BY 1, 2
     ),
     ranked AS (
       SELECT key, label, tickets, reservations, "grossRevenue", refunds, revenue,
              rank() OVER (ORDER BY revenue DESC) AS "rank",
              round(100 * revenue / nullif(sum(revenue) OVER (), 0), 2) AS "sharePct",
              sum(revenue) OVER (ORDER BY ${g.order} ROWS UNBOUNDED PRECEDING) AS "cumulativeRevenue"
       FROM grouped
     )
     SELECT
       (SELECT json_build_object('tickets', coalesce(sum(tickets), 0),
                                 'reservations', count(*) FILTER (WHERE tickets > 0),
                                 'grossRevenue', coalesce(sum(gross), 0),
                                 'refunds', coalesce(sum(refunded), 0),
                                 'revenue', coalesce(sum(gross - refunded), 0)) FROM counted) AS totals,
       coalesce((SELECT json_agg(ranked ORDER BY ${g.order}) FROM ranked), '[]') AS rows`,
    [q.from ?? null, q.to ?? null, q.tz],
  );
  res.json({ groupBy: q.groupBy, ...meta(q), totals: rows[0].totals, data: rows[0].rows });
});

/** Per-showtime occupancy (paginated) plus an overall summary for the range. Cancelled showtimes are excluded. */
adminReportsRouter.get('/occupancy', async (req, res) => {
  const q = occupancyQuery.parse(req.query);
  const base = `
    WITH ${MONEY_CTE},
    st AS (
      SELECT s.id, s.starts_at, s.movie_id, s.hall_id FROM showtimes s
      WHERE s.status = 'scheduled' AND ${inLocalDays('s.starts_at', '$1', '$2', '$3')}
    ),
    cap AS (SELECT hall_id, count(*) AS capacity FROM seats GROUP BY hall_id),
    sold AS (
      SELECT showtime_id, sum(tickets) AS seats_sold, sum(gross - refunded) AS revenue
      FROM money GROUP BY showtime_id
    ),
    per_show AS (
      SELECT st.id AS "showtimeId", st.starts_at AS "startsAt", st.movie_id AS "movieId", m.title AS "movieTitle",
             st.hall_id AS "hallId", h.name AS "hallName", cap.capacity,
             coalesce(sold.seats_sold, 0) AS "seatsSold",
             round(100.0 * coalesce(sold.seats_sold, 0) / nullif(cap.capacity, 0), 2) AS "occupancyPct",
             coalesce(sold.revenue, 0) AS revenue
      FROM st
      JOIN movies m ON m.id = st.movie_id
      JOIN halls h ON h.id = st.hall_id
      JOIN cap ON cap.hall_id = st.hall_id
      LEFT JOIN sold ON sold.showtime_id = st.id
    )`;
  const params = [q.from ?? null, q.to ?? null, q.tz];
  const [page, summary] = await Promise.all([
    paginated(`${base} SELECT * FROM per_show ORDER BY "startsAt", "showtimeId"`, params, q),
    pool.query(
      `${base} SELECT count(*) AS showtimes, coalesce(sum(capacity), 0) AS capacity,
                      coalesce(sum("seatsSold"), 0) AS "seatsSold",
                      round(100.0 * sum("seatsSold") / nullif(sum(capacity), 0), 2) AS "occupancyPct",
                      coalesce(sum(revenue), 0) AS revenue
               FROM per_show`,
      params,
    ),
  ]);
  res.json({ ...meta(q), summary: summary.rows[0], ...page });
});

/** Movies ranked by net revenue (ties share a rank), with tickets, showtimes and average occupancy. */
adminReportsRouter.get('/top-movies', async (req, res) => {
  const q = topMoviesQuery.parse(req.query);
  const { rows } = await pool.query(
    `WITH ${MONEY_CTE},
     st AS (
       SELECT s.id, s.movie_id, (SELECT count(*) FROM seats se WHERE se.hall_id = s.hall_id) AS capacity
       FROM showtimes s
       WHERE s.status = 'scheduled' AND ${inLocalDays('s.starts_at', '$1', '$2', '$3')}
     ),
     per_show AS (
       SELECT showtime_id, sum(tickets) AS tickets, sum(gross - refunded) AS revenue FROM money GROUP BY showtime_id
     ),
     per_movie AS (
       SELECT st.movie_id, count(*) AS showtimes, sum(st.capacity) AS capacity,
              coalesce(sum(x.tickets), 0) AS tickets, coalesce(sum(x.revenue), 0) AS revenue
       FROM st LEFT JOIN per_show x ON x.showtime_id = st.id
       GROUP BY st.movie_id
     )
     SELECT rank() OVER (ORDER BY pm.revenue DESC) AS "rank",
            m.id AS "movieId", m.title, pm.showtimes, pm.tickets, pm.revenue,
            round(100.0 * pm.tickets / nullif(pm.capacity, 0), 2) AS "occupancyPct",
            round(100 * pm.revenue / nullif(sum(pm.revenue) OVER (), 0), 2) AS "revenueSharePct"
     FROM per_movie pm JOIN movies m ON m.id = pm.movie_id
     ORDER BY "rank", m.id
     LIMIT $4`,
    [q.from ?? null, q.to ?? null, q.tz, q.limit],
  );
  res.json({ ...meta(q), limit: q.limit, data: rows });
});
