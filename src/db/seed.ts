import bcrypt from 'bcrypt';
import type { PoolClient } from 'pg';
import { config } from '../config';
import { createHall } from '../services/halls';
import { pool, withTransaction } from './pool';
import { upsertAdmin } from './seed-admin';

// `npm run seed` WIPES all application data and reloads the demo data, so it refuses to run in production.
// `npm run seed:demo` (seed-demo.ts) loads the same data without wiping, only into a database with no movies.
const GENRES = ['Action', 'Comedy', 'Drama', 'Sci-Fi', 'Horror', 'Animation'];
const MOVIES: { title: string; duration: number; rating: string; genres: string[]; description: string }[] = [
  { title: 'The Last Monsoon', duration: 142, rating: 'UA', genres: ['Drama'], description: 'A fishing village waits out one final storm.' },
  { title: 'Orbit of Ashes', duration: 128, rating: 'UA', genres: ['Sci-Fi', 'Action'], description: 'A salvage crew finds a station that should not exist.' },
  { title: 'Laugh Track', duration: 104, rating: 'U', genres: ['Comedy'], description: 'A sitcom audience member refuses to stop laughing.' },
  { title: 'The Hollow Lantern', duration: 98, rating: 'A', genres: ['Horror'], description: 'A lighthouse keeper hears knocking from below.' },
  { title: 'Paper Kites', duration: 95, rating: 'U', genres: ['Animation', 'Comedy'], description: 'Two kites try to win the city festival.' },
  { title: 'Iron Tide', duration: 136, rating: 'UA', genres: ['Action'], description: 'A dockworker uncovers a smuggling empire.' },
  { title: 'Signal Lost', duration: 117, rating: 'A', genres: ['Sci-Fi', 'Horror'], description: 'A radio operator receives the news a day early.' },
  { title: 'Second Innings', duration: 125, rating: 'U', genres: ['Drama', 'Comedy'], description: 'A retired cricketer coaches a hopeless village team.' },
];
const HALLS = [
  { name: 'Hall 1', totalRows: 6, seatsPerRow: 10, premiumRows: 1, reclinerRows: 1, basePrice: 200, firstStart: 10 * 60 },
  { name: 'Hall 2', totalRows: 10, seatsPerRow: 14, premiumRows: 2, reclinerRows: 1, basePrice: 250, firstStart: 10 * 60 + 30 },
  { name: 'Hall 3 IMAX', totalRows: 14, seatsPerRow: 20, premiumRows: 4, reclinerRows: 2, basePrice: 350, firstStart: 11 * 60 },
];
const USERS = [
  { name: 'Asha Rao', email: 'asha@example.com' },
  { name: 'Vikram Shah', email: 'vikram@example.com' },
  { name: 'Meera Iyer', email: 'meera@example.com' },
];
const USER_PASSWORD = 'Password@123';
const LAST_START = 22 * 60; // no show starts after 22:00 local time

/** Inserts the demo catalogue, users and bookings. Deletes nothing except the emails its own bookings queued. */
export async function loadDemoData(c: PoolClient) {
  await upsertAdmin(c);
  const userHash = await bcrypt.hash(USER_PASSWORD, config.BCRYPT_ROUNDS);
  const userIds: number[] = [];
  for (const u of USERS) {
    const { rows } = await c.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id`,
      [u.name, u.email, userHash],
    );
    userIds.push(rows[0].id);
  }

  await c.query(`INSERT INTO genres (name) SELECT unnest($1::text[]) ON CONFLICT (name) DO NOTHING`, [GENRES]);

  const movies: { id: number; duration: number }[] = [];
  for (const [i, m] of MOVIES.entries()) {
    const { rows } = await c.query(
      `INSERT INTO movies (title, description, poster_url, duration_minutes, rating, release_date)
       VALUES ($1, $2, $3, $4, $5, current_date - $6::int) RETURNING id`,
      [m.title, m.description, `https://posters.example.com/${i + 1}.jpg`, m.duration, m.rating, 7 * i],
    );
    await c.query(
      `INSERT INTO movie_genres (movie_id, genre_id) SELECT $1, id FROM genres WHERE name = ANY($2::text[])`,
      [rows[0].id, m.genres],
    );
    movies.push({ id: rows[0].id, duration: m.duration });
  }

  // Showtimes for today + the next 6 days. Each slot starts after the previous one ends
  // (duration + 15 min cleaning), rounded up to a quarter hour, so a hall never overlaps.
  // Slots already in the past today are skipped.
  let movieCursor = 0;
  for (const [hi, h] of HALLS.entries()) {
    const hall = await createHall(c, h);
    for (let day = 0; day < 7; day++) {
      for (let minute = h.firstStart; minute <= LAST_START; ) {
        const movie = movies[(movieCursor++ + hi) % movies.length];
        await c.query(
          `INSERT INTO showtimes (movie_id, hall_id, starts_at, ends_at, base_price)
           SELECT $1, $2, s, s, $3
           FROM (SELECT ((now() AT TIME ZONE $4)::date + $5::int + make_interval(mins => $6)) AT TIME ZONE $4 AS s) t
           WHERE s > now()`,
          [movie.id, hall.id, h.basePrice, config.DEFAULT_TZ, day, minute],
        );
        minute += Math.ceil((movie.duration + 15) / 15) * 15;
      }
    }
  }

  // Sample reservations, following the real flow: pending_payment -> captured (mock) payment ->
  // confirmed. The last one is then cancelled and refunded; the one before stays unpaid.
  const { rows: upcoming } = await c.query(
    `SELECT id, hall_id FROM showtimes WHERE starts_at > now() + interval '2 hours' ORDER BY starts_at, id LIMIT 7`,
  );
  const reservationIds: number[] = [];
  for (const [i, st] of upcoming.entries()) {
    const { rows: r } = await c.query(
      `INSERT INTO reservations (user_id, showtime_id, status, payment_due_at)
       VALUES ($1, $2, 'pending_payment', now() + make_interval(secs => $3)) RETURNING id`,
      [userIds[i % userIds.length], st.id, config.PAYMENT_TTL_SECONDS],
    );
    const reservationId = r[0].id;
    reservationIds.push(reservationId);
    await c.query(
      `INSERT INTO reservation_seats (reservation_id, showtime_id, seat_id)
       SELECT $1, $2, id FROM seats WHERE hall_id = $3 ORDER BY row_label DESC, seat_number OFFSET $4 LIMIT $5`,
      [reservationId, st.id, st.hall_id, i * 4, 2 + (i % 3)],
    );
    await c.query(
      `UPDATE reservations SET total_amount = (SELECT sum(price_paid) FROM reservation_seats WHERE reservation_id = $1)
       WHERE id = $1`,
      [reservationId],
    );
    if (i === upcoming.length - 2) continue; // left unpaid

    const { rows: p } = await c.query(
      `INSERT INTO payments (reservation_id, amount, currency, provider)
       SELECT id, total_amount, $2, 'mock' FROM reservations WHERE id = $1 RETURNING id, amount`,
      [reservationId, config.CURRENCY],
    );
    await c.query(`UPDATE payments SET status = 'captured', provider_ref = $2 WHERE id = $1`, [
      p[0].id,
      `mock_ch_seed_${reservationId}`,
    ]);
    await c.query(`UPDATE reservations SET status = 'confirmed' WHERE id = $1`, [reservationId]);

    if (i === upcoming.length - 1) {
      await c.query(`UPDATE reservations SET status = 'cancelled' WHERE id = $1`, [reservationId]);
      await c.query(
        `INSERT INTO refunds (payment_id, reservation_id, amount, status, provider_ref)
         VALUES ($1, $2, $3, 'succeeded', $4)`,
        [p[0].id, reservationId, p[0].amount, `mock_rf_seed_${reservationId}`],
      );
    }
  }
  // The status triggers queued emails for these demo bookings; they are history, so don't send them.
  await c.query(`DELETE FROM notifications_outbox WHERE reservation_id = ANY($1::int[])`, [reservationIds]);
}

export async function printDemoSummary() {
  const { rows } = await pool.query(`SELECT
      (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM genres) AS genres,
      (SELECT count(*) FROM movies) AS movies, (SELECT count(*) FROM halls) AS halls,
      (SELECT count(*) FROM seats) AS seats, (SELECT count(*) FROM showtimes) AS showtimes,
      (SELECT count(*) FROM reservations) AS reservations`);
  console.log('Seeded:', rows[0]);
  console.log(`Admin: ${config.ADMIN_EMAIL}. Users: ${USERS.map((u) => u.email).join(', ')} (password ${USER_PASSWORD})`);
}

async function seed() {
  if (config.NODE_ENV === 'production') throw new Error('Refusing to seed a production database');
  await withTransaction(async (c) => {
    await c.query(`TRUNCATE users, genres, movies, movie_genres, halls, seats, showtimes,
                   reservations, reservation_seats RESTART IDENTITY CASCADE`);
    await loadDemoData(c);
  });
  await printDemoSummary();
}

if (require.main === module) {
  seed()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
