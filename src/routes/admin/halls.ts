import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../db/pool';
import { AppError, notFound } from '../../errors';
import { id, idParam, pageQuery, paginated } from '../../lib/http';
import { createHall } from '../../services/halls';

export const adminHallsRouter = Router();

export const hallRenameBody = z.object({ name: z.string().trim().min(1).max(100) });
export const seatParams = idParam.extend({ seatId: id });
export const seatTypeBody = z.object({ type: z.enum(['regular', 'premium', 'recliner']) });

const HALL_SELECT = `
  SELECT h.id, h.name, h.total_rows AS "totalRows", h.seats_per_row AS "seatsPerRow", h.created_at AS "createdAt",
         count(s.id) AS capacity,
         json_build_object(
           'regular',  count(s.id) FILTER (WHERE s.seat_type = 'regular'),
           'premium',  count(s.id) FILTER (WHERE s.seat_type = 'premium'),
           'recliner', count(s.id) FILTER (WHERE s.seat_type = 'recliner')) AS "seatCounts"
  FROM halls h LEFT JOIN seats s ON s.hall_id = h.id`;

export const hallBody = z
  .object({
    name: z.string().trim().min(1).max(100),
    totalRows: z.number().int().min(1).max(26),
    seatsPerRow: z.number().int().min(1).max(50),
    premiumRows: z.number().int().min(0).max(26).default(0),
    reclinerRows: z.number().int().min(0).max(26).default(0),
  })
  .refine((h) => h.premiumRows + h.reclinerRows <= h.totalRows, {
    message: 'premiumRows + reclinerRows cannot exceed totalRows',
    path: ['premiumRows'],
  });

const duplicate = (err: { code?: string }) => {
  if (err.code === '23505') throw new AppError(409, 'HALL_EXISTS', 'A hall with this name already exists');
  throw err;
};

async function getHall(hallId: number) {
  const { rows } = await pool.query(`${HALL_SELECT} WHERE h.id = $1 GROUP BY h.id`, [hallId]);
  if (!rows[0]) throw notFound('Hall');
  const seats = await pool.query(
    `SELECT id, row_label AS "row", seat_number AS "number", seat_type AS "type"
     FROM seats WHERE hall_id = $1 ORDER BY row_label, seat_number`,
    [hallId],
  );
  return { ...rows[0], seats: seats.rows };
}

adminHallsRouter.get('/', async (req, res) => {
  res.json(await paginated(`${HALL_SELECT} GROUP BY h.id ORDER BY h.name`, [], pageQuery.parse(req.query)));
});

adminHallsRouter.get('/:id', async (req, res) => {
  res.json({ hall: await getHall(idParam.parse(req.params).id) });
});

/** Creates the hall and generates its seats in one transaction. */
adminHallsRouter.post('/', async (req, res) => {
  const body = hallBody.parse(req.body);
  const hall = await withTransaction((c) => createHall(c, body)).catch(duplicate);
  res.status(201).json({ hall: await getHall(hall.id) });
});

// Only the name is editable: the seat grid may already be referenced by reservations.
adminHallsRouter.patch('/:id', async (req, res) => {
  const { id: hallId } = idParam.parse(req.params);
  const { name } = hallRenameBody.parse(req.body);
  const { rowCount } = await pool.query(`UPDATE halls SET name = $2 WHERE id = $1`, [hallId, name]).catch(duplicate);
  if (!rowCount) throw notFound('Hall');
  res.json({ hall: await getHall(hallId) });
});

// Re-typing a seat changes future prices only; price_paid on past bookings is frozen.
adminHallsRouter.patch('/:id/seats/:seatId', async (req, res) => {
  const { id: hallId, seatId } = seatParams.parse(req.params);
  const { type } = seatTypeBody.parse(req.body);
  const { rows } = await pool.query(
    `UPDATE seats SET seat_type = $3 WHERE id = $2 AND hall_id = $1
     RETURNING id, row_label AS "row", seat_number AS "number", seat_type AS "type"`,
    [hallId, seatId, type],
  );
  if (!rows[0]) throw notFound('Seat');
  res.json({ seat: rows[0] });
});

// Fails with 409 IN_USE (FK) if any showtime ever used the hall.
adminHallsRouter.delete('/:id', async (req, res) => {
  const { id: hallId } = idParam.parse(req.params);
  const { rowCount } = await pool.query(`DELETE FROM halls WHERE id = $1`, [hallId]);
  if (!rowCount) throw notFound('Hall');
  res.status(204).end();
});
