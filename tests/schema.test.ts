import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { hoursFromNow, makeHall, makeMovie, makeShowtime } from './helpers';

afterAll(() => pool.end());

async function insertReservation(showtimeId: number, seatIds: number[]) {
  const { rows: u } = await pool.query(
    `INSERT INTO users (name, email, password_hash) VALUES ('t', $1, 'x') RETURNING id`,
    [`schema-${Math.random()}@test.dev`],
  );
  const { rows } = await pool.query(`INSERT INTO reservations (user_id, showtime_id) VALUES ($1, $2) RETURNING id`, [
    u[0].id,
    showtimeId,
  ]);
  await pool.query(
    `INSERT INTO reservation_seats (reservation_id, showtime_id, seat_id) SELECT $1, $2, unnest($3::int[])`,
    [rows[0].id, showtimeId, seatIds],
  );
  return rows[0].id as number;
}

describe('database-level rules', () => {
  it('computes ends_at = start + duration + 15 minutes', async () => {
    const movie = await makeMovie(100);
    const hall = await makeHall();
    const st = await makeShowtime(movie.id, hall.id, hoursFromNow(5));
    expect(st.ends_at.getTime() - st.starts_at.getTime()).toBe(115 * 60_000);
  });

  it('rejects overlapping showtimes in one hall (exclusion constraint), allows back-to-back', async () => {
    const movie = await makeMovie(45); // 60 min with buffer
    const hall = await makeHall();
    const start = hoursFromNow(10);
    await makeShowtime(movie.id, hall.id, start);
    await expect(makeShowtime(movie.id, hall.id, new Date(start.getTime() + 30 * 60_000))).rejects.toMatchObject({
      code: '23P01',
    });
    await expect(makeShowtime(movie.id, hall.id, new Date(start.getTime() + 60 * 60_000))).resolves.toBeTruthy();
  });

  it('prevents double booking via the partial unique index and prices seats by type', async () => {
    const movie = await makeMovie();
    const hall = await makeHall(3, 2, 1, 1); // row A regular, B premium, C recliner
    const st = await makeShowtime(movie.id, hall.id, hoursFromNow(3), 100);
    const ids = hall.seats.map((s: { id: number }) => s.id);
    const resId = await insertReservation(st.id, [ids[0], ids[2], ids[4]]);
    const { rows } = await pool.query(
      `SELECT price_paid FROM reservation_seats WHERE reservation_id = $1 ORDER BY seat_id`,
      [resId],
    );
    expect(rows.map((r) => r.price_paid)).toEqual([100, 150, 200]);
    await expect(insertReservation(st.id, [ids[0]])).rejects.toMatchObject({ code: '23505' });

    // Cancelling frees the seat (trigger cascades to reservation_seats).
    await pool.query(`UPDATE reservations SET status = 'cancelled' WHERE id = $1`, [resId]);
    await expect(insertReservation(st.id, [ids[0]])).resolves.toBeTypeOf('number');
  });

  it('rejects seats from another hall, started showtimes and more than 10 seats', async () => {
    const movie = await makeMovie();
    const hall = await makeHall(3, 5, 0, 0);
    const other = await makeHall(1, 1, 0, 0);
    const st = await makeShowtime(movie.id, hall.id, hoursFromNow(4));
    await expect(insertReservation(st.id, [other.seats[0].id])).rejects.toMatchObject({ code: expect.stringMatching(/^MR4/) });
    await expect(insertReservation(st.id, hall.seats.slice(0, 11).map((s: { id: number }) => s.id))).rejects.toMatchObject({
      code: expect.stringMatching(/^MR4/),
    });
    await pool.query(`UPDATE showtimes SET starts_at = now() - interval '5 minutes' WHERE id = $1`, [st.id]);
    await expect(insertReservation(st.id, [hall.seats[0].id])).rejects.toMatchObject({ code: expect.stringMatching(/^MR4/) });
  });

  it('blocks soft-deleting a movie with future confirmed reservations', async () => {
    const movie = await makeMovie();
    const hall = await makeHall();
    const st = await makeShowtime(movie.id, hall.id, hoursFromNow(6));
    await insertReservation(st.id, [hall.seats[0].id]);
    await expect(pool.query(`UPDATE movies SET deleted_at = now() WHERE id = $1`, [movie.id])).rejects.toMatchObject({
      code: 'MR409',
    });
  });
});
