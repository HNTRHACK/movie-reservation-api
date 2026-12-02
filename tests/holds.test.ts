import request from 'supertest';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { pool } from '../src/db/pool';
import { cleanupExpiredHolds } from '../src/jobs';
import { hoursFromNow, makeHall, makeMovie, makeShowtime, makeUser } from './helpers';

let server: Server;
beforeAll(() => {
  server = createApp().listen(0);
});
afterAll(async () => {
  server.close();
  await pool.end();
});

type Auth = Record<string, string>;

async function setup() {
  const movie = await makeMovie(100);
  const hall = await makeHall(3, 4, 1, 1);
  const showtime = await makeShowtime(movie.id, hall.id, hoursFromNow(48), 200);
  return { showtime, seats: hall.seats, hall };
}

const hold = (auth: Auth, showtimeId: number, seatIds: number[]) =>
  request(server).post(`/showtimes/${showtimeId}/holds`).set(auth).send({ seatIds });
const book = (auth: Auth, body: object) => request(server).post('/reservations').set(auth).send(body);
const seatStatus = async (showtimeId: number, seatId: number) =>
  (await request(server).get(`/showtimes/${showtimeId}/seats`)).body.seats.find((s: { id: number }) => s.id === seatId)
    .status as string;

/** Makes a hold look as if it was taken `minutes` ago and has already run out. */
const expireHold = (holdId: string) =>
  pool.query(
    `UPDATE seat_holds SET held_at = now() - interval '10 minutes', expires_at = now() - interval '1 second' WHERE hold_id = $1`,
    [holdId],
  );

describe('POST /showtimes/:id/holds', () => {
  it('holds seats for HOLD_TTL_SECONDS and shows them as held in the seat map', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const before = Date.now();
    const res = await hold(user.auth, showtime.id, [seats[1].id, seats[0].id]);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ showtimeId: showtime.id, seatIds: [seats[0].id, seats[1].id] });
    expect(res.body.holdId).toMatch(/^[0-9a-f-]{36}$/);
    const ttl = new Date(res.body.expiresAt).getTime() - before;
    expect(ttl).toBeGreaterThan(config.HOLD_TTL_SECONDS * 1000 - 5_000);
    expect(ttl).toBeLessThan(config.HOLD_TTL_SECONDS * 1000 + 5_000);

    expect(await seatStatus(showtime.id, seats[0].id)).toBe('held');
    const map = (await request(server).get(`/showtimes/${showtime.id}/seats`)).body;
    expect(map.availableSeats).toBe(10);
  });

  it('blocks other users from holding or booking held seats (409 SEATS_HELD)', async () => {
    const { showtime, seats } = await setup();
    const [a, b] = await Promise.all([makeUser(), makeUser()]);
    await hold(a.auth, showtime.id, [seats[0].id]).expect(201);

    const otherHold = await hold(b.auth, showtime.id, [seats[0].id, seats[1].id]);
    expect(otherHold.status).toBe(409);
    expect(otherHold.body.error).toMatchObject({ code: 'SEATS_HELD', details: { seats: [{ id: seats[0].id }] } });

    const otherBook = await book(b.auth, { showtimeId: showtime.id, seatIds: [seats[0].id] });
    expect(otherBook.status).toBe(409);
    expect(otherBook.body.error.code).toBe('SEATS_HELD');
  });

  it('refuses booked seats, other-hall seats, >10 seats, started showtimes, anonymous users', async () => {
    const { showtime, seats } = await setup();
    const other = await makeHall(1, 1, 0, 0);
    const user = await makeUser();
    await book(user.auth, { showtimeId: showtime.id, seatIds: [seats[0].id] }).expect(201);
    expect((await hold(user.auth, showtime.id, [seats[0].id])).body.error.code).toBe('SEATS_TAKEN');
    expect((await hold(user.auth, showtime.id, [other.seats[0].id])).status).toBe(400);
    expect((await hold(user.auth, showtime.id, seats.slice(0, 11).map((s) => s.id))).status).toBe(400);
    expect((await request(server).post(`/showtimes/${showtime.id}/holds`).send({ seatIds: [seats[1].id] })).status).toBe(401);
    await pool.query(`UPDATE showtimes SET starts_at = now() - interval '1 minute' WHERE id = $1`, [showtime.id]);
    expect((await hold(user.auth, showtime.id, [seats[1].id])).body.error.code).toBe('SHOWTIME_STARTED');
  });

  it('CONCURRENCY: 20 parallel holds on one seat -> exactly 1 succeeds', async () => {
    const { showtime, seats } = await setup();
    const users = await Promise.all(Array.from({ length: 20 }, () => makeUser()));
    const results = await Promise.all(users.map((u) => hold(u.auth, showtime.id, [seats[5].id])));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(19);
    const { rows } = await pool.query(`SELECT count(*) AS n FROM seat_holds WHERE showtime_id = $1`, [showtime.id]);
    expect(rows[0].n).toBe(1);
  });

  it('CONCURRENCY: 10 holds racing 10 bookings for one seat -> exactly 1 succeeds overall', async () => {
    const { showtime, seats } = await setup();
    const users = await Promise.all(Array.from({ length: 20 }, () => makeUser()));
    const results = await Promise.all(
      users.map((u, i) =>
        i % 2 ? hold(u.auth, showtime.id, [seats[7].id]) : book(u.auth, { showtimeId: showtime.id, seatIds: [seats[7].id] }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(19);
  });
});

describe('booking from a hold', () => {
  it('owner turns the hold into a reservation; the hold is gone and the seats are taken', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const h = (await hold(user.auth, showtime.id, [seats[4].id, seats[8].id])).body;
    const res = await book(user.auth, { holdId: h.holdId });
    expect(res.status).toBe(201);
    expect(res.body.reservation).toMatchObject({ status: 'pending_payment', totalAmount: 300 + 400 });
    expect(await seatStatus(showtime.id, seats[4].id)).toBe('taken');
    const { rows } = await pool.query(`SELECT count(*) AS n FROM seat_holds WHERE hold_id = $1`, [h.holdId]);
    expect(rows[0].n).toBe(0);
    // A hold can only be used once.
    expect((await book(user.auth, { holdId: h.holdId })).status).toBe(404);
  });

  it("refuses someone else's hold (403), an expired hold (409), an unknown or malformed hold", async () => {
    const { showtime, seats } = await setup();
    const [owner, thief] = await Promise.all([makeUser(), makeUser()]);
    const h = (await hold(owner.auth, showtime.id, [seats[0].id])).body;
    expect((await book(thief.auth, { holdId: h.holdId })).status).toBe(403);

    await expireHold(h.holdId);
    const expired = await book(owner.auth, { holdId: h.holdId });
    expect(expired.status).toBe(409);
    expect(expired.body.error.code).toBe('HOLD_EXPIRED');

    expect((await book(owner.auth, { holdId: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
    expect((await book(owner.auth, { holdId: 'nope' })).status).toBe(400);
    expect((await book(owner.auth, { holdId: h.holdId, seatIds: [1] })).status).toBe(400);
  });

  it('still lets the seat holder book only through the hold, not directly', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    await hold(user.auth, showtime.id, [seats[0].id]).expect(201);
    expect((await book(user.auth, { showtimeId: showtime.id, seatIds: [seats[0].id] })).status).toBe(409);
  });
});

describe('releasing and expiry', () => {
  it('DELETE /holds/:id releases your own hold early; others get 403, unknown 404', async () => {
    const { showtime, seats } = await setup();
    const [owner, other] = await Promise.all([makeUser(), makeUser()]);
    const h = (await hold(owner.auth, showtime.id, [seats[2].id])).body;
    expect((await request(server).delete(`/holds/${h.holdId}`).set(other.auth)).status).toBe(403);
    expect((await request(server).delete(`/holds/${h.holdId}`).set(owner.auth)).status).toBe(204);
    expect(await seatStatus(showtime.id, seats[2].id)).toBe('available');
    expect((await request(server).delete(`/holds/${h.holdId}`).set(owner.auth)).status).toBe(404);
    expect((await request(server).delete('/holds/not-a-uuid').set(owner.auth)).status).toBe(400);
    await hold(other.auth, showtime.id, [seats[2].id]).expect(201);
  });

  it('expired holds stop counting without any cleanup, and the cleanup job deletes them', async () => {
    const { showtime, seats } = await setup();
    const [a, b] = await Promise.all([makeUser(), makeUser()]);
    const h = (await hold(a.auth, showtime.id, [seats[3].id])).body;
    await expireHold(h.holdId);

    expect(await seatStatus(showtime.id, seats[3].id)).toBe('available');
    await hold(b.auth, showtime.id, [seats[3].id]).expect(201); // EXCLUDE ranges no longer overlap

    expect(await cleanupExpiredHolds()).toBeGreaterThanOrEqual(1);
    const { rows } = await pool.query(`SELECT count(*) AS n FROM seat_holds WHERE hold_id = $1`, [h.holdId]);
    expect(rows[0].n).toBe(0);
    expect(await seatStatus(showtime.id, seats[3].id)).toBe('held'); // b's hold is untouched
  });
});

describe('database-level hold rules', () => {
  const insertHold = (userId: number, showtimeId: number, seatId: number) =>
    pool.query(
      `INSERT INTO seat_holds (hold_id, user_id, showtime_id, seat_id, expires_at)
       VALUES (gen_random_uuid(), $1, $2, $3, now() + interval '5 minutes')`,
      [userId, showtimeId, seatId],
    );

  it('rejects overlapping holds, holds on booked seats, and bookings of held seats', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    await insertHold(user.id, showtime.id, seats[0].id);
    await expect(insertHold(user.id, showtime.id, seats[0].id)).rejects.toMatchObject({ code: '23P01' });

    const { rows } = await pool.query(`INSERT INTO reservations (user_id, showtime_id) VALUES ($1, $2) RETURNING id`, [
      user.id,
      showtime.id,
    ]);
    await expect(
      pool.query(`INSERT INTO reservation_seats (reservation_id, showtime_id, seat_id) VALUES ($1, $2, $3)`, [
        rows[0].id,
        showtime.id,
        seats[0].id,
      ]),
    ).rejects.toMatchObject({ code: 'MR409' });

    await pool.query(`INSERT INTO reservation_seats (reservation_id, showtime_id, seat_id) VALUES ($1, $2, $3)`, [
      rows[0].id,
      showtime.id,
      seats[1].id,
    ]);
    await expect(insertHold(user.id, showtime.id, seats[1].id)).rejects.toMatchObject({ code: 'MR409' });
  });
});
