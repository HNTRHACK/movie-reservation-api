import { pool, withTransaction } from '../src/db/pool';
import { signToken } from '../src/middleware/auth';
import { createHall } from '../src/services/halls';

let counter = 0;
/** Unique suffix so test files never collide on UNIQUE columns in the shared test database. */
export const uniq = (prefix = 'x') => `${prefix}-${Date.now().toString(36)}-${++counter}`;

export const hoursFromNow = (h: number) => new Date(Date.now() + h * 3600_000);

export async function makeMovie(durationMinutes = 100) {
  const { rows } = await pool.query(
    `INSERT INTO movies (title, duration_minutes) VALUES ($1, $2) RETURNING *`,
    [uniq('Movie'), durationMinutes],
  );
  return rows[0] as { id: number; title: string; duration_minutes: number };
}

export async function makeHall(totalRows = 3, seatsPerRow = 4, premiumRows = 1, reclinerRows = 1) {
  const hall: { id: number; name: string } = await withTransaction((c) =>
    createHall(c, { name: uniq('Hall'), totalRows, seatsPerRow, premiumRows, reclinerRows }),
  );
  const { rows } = await pool.query(
    `SELECT id, row_label, seat_number, seat_type FROM seats WHERE hall_id = $1 ORDER BY row_label, seat_number`,
    [hall.id],
  );
  return { ...hall, seats: rows as { id: number; row_label: string; seat_number: number; seat_type: string }[] };
}

export async function makeShowtime(movieId: number, hallId: number, startsAt: Date, basePrice = 100) {
  const { rows } = await pool.query(
    `INSERT INTO showtimes (movie_id, hall_id, starts_at, ends_at, base_price)
     VALUES ($1, $2, $3, $3, $4) RETURNING *`,
    [movieId, hallId, startsAt, basePrice],
  );
  return rows[0] as { id: number; starts_at: Date; ends_at: Date; base_price: number };
}

/** Moves a showtime into the past (bypassing the API, which refuses past start times). */
export async function backdateShowtime(showtimeId: number) {
  await pool.query(`UPDATE showtimes SET starts_at = now() - interval '1 hour' WHERE id = $1`, [showtimeId]);
}

/** Creates a user directly in the database and returns it with a valid bearer header. */
export async function makeUser(role: 'user' | 'admin' = 'user') {
  const { rows } = await pool.query(
    `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, 'not-a-real-hash', $3) RETURNING id, role`,
    ['Test User', `${uniq(role)}@test.dev`, role],
  );
  const token = signToken(rows[0]);
  return { id: rows[0].id as number, token, auth: { Authorization: `Bearer ${token}` } };
}
