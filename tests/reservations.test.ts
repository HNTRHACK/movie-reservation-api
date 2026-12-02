import request from 'supertest';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { backdateShowtime, hoursFromNow, makeHall, makeMovie, makeShowtime, makeUser } from './helpers';

let server: Server;
beforeAll(() => {
  server = createApp().listen(0);
});
afterAll(async () => {
  server.close();
  await pool.end();
});

type Seat = { id: number; row: string; number: number; type: string; price: number; status: string };

/** A fresh movie + 3x4 hall (row A regular, B premium, C recliner) + showtime `hours` from now at base 200. */
async function setup(hours = 48) {
  const movie = await makeMovie(100);
  const hall = await makeHall(3, 4, 1, 1);
  const showtime = await makeShowtime(movie.id, hall.id, hoursFromNow(hours), 200);
  return { movie, hall, showtime, seats: hall.seats };
}

const reserve = (auth: Record<string, string>, showtimeId: number, seatIds: number[]) =>
  request(server).post('/reservations').set(auth).send({ showtimeId, seatIds });

const seatMap = async (showtimeId: number) => (await request(server).get(`/showtimes/${showtimeId}/seats`)).body;

describe('seat map', () => {
  it('lists every seat with type-based price and availability', async () => {
    const { showtime } = await setup();
    const map = await seatMap(showtime.id);
    expect(map.capacity).toBe(12);
    expect(map.availableSeats).toBe(12);
    const priceByType = Object.fromEntries(map.seats.map((s: Seat) => [s.type, s.price]));
    expect(priceByType).toEqual({ regular: 200, premium: 300, recliner: 400 });
    expect(map.showtime).toMatchObject({ id: showtime.id, basePrice: 200, bookable: true });
    expect((await request(server).get('/showtimes/999999/seats')).status).toBe(404);
  });
});

describe('POST /reservations', () => {
  it('reserves seats, prices them by type, and marks them taken', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const res = await reserve(user.auth, showtime.id, [seats[0].id, seats[4].id, seats[8].id]);
    expect(res.status).toBe(201);
    expect(res.body.reservation).toMatchObject({ userId: user.id, status: 'pending_payment', totalAmount: 900 });
    expect(res.body.reservation.seats.map((s: { pricePaid: number }) => s.pricePaid)).toEqual([200, 300, 400]);
    expect(res.body.reservation.showtime.id).toBe(showtime.id);

    const map = await seatMap(showtime.id);
    expect(map.availableSeats).toBe(9);
    expect(map.seats.filter((s: Seat) => s.status === 'taken').map((s: Seat) => s.id)).toEqual([
      seats[0].id,
      seats[4].id,
      seats[8].id,
    ]);
  });

  it('CONCURRENCY: 20 parallel requests for the same seat -> exactly 1 succeeds, 19 get 409', async () => {
    const { showtime, seats } = await setup();
    const users = await Promise.all(Array.from({ length: 20 }, () => makeUser()));
    const results = await Promise.all(users.map((u) => reserve(u.auth, showtime.id, [seats[5].id])));

    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(19);
    for (const r of results.filter((x) => x.status === 409)) {
      expect(r.body.error.code).toBe('SEATS_TAKEN');
      expect(r.body.error.details.seats).toEqual([{ id: seats[5].id, row: seats[5].row_label, number: seats[5].seat_number }]);
    }
    const { rows } = await pool.query(
      `SELECT count(*) AS n FROM reservation_seats WHERE showtime_id = $1 AND status IN ('confirmed', 'pending_payment')`,
      [showtime.id],
    );
    expect(rows[0].n).toBe(1);
  });

  it('CONCURRENCY: overlapping multi-seat requests never double-book', async () => {
    const { showtime, seats } = await setup();
    const users = await Promise.all(Array.from({ length: 10 }, () => makeUser()));
    // Each request wants two neighbouring seats, so every pair overlaps the next.
    const results = await Promise.all(
      users.map((u, i) => reserve(u.auth, showtime.id, [seats[i % 6].id, seats[(i % 6) + 1].id])),
    );
    expect(results.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    const { rows } = await pool.query(
      `SELECT seat_id, count(*) AS n FROM reservation_seats WHERE showtime_id = $1 AND status IN ('confirmed', 'pending_payment') GROUP BY seat_id`,
      [showtime.id],
    );
    expect(rows.every((r) => r.n === 1)).toBe(true);
    expect(rows).toHaveLength(results.filter((r) => r.status === 201).length * 2);
  });

  it('rejects the request with 409 listing every seat already taken', async () => {
    const { showtime, seats } = await setup();
    const a = await makeUser();
    const b = await makeUser();
    await reserve(a.auth, showtime.id, [seats[0].id, seats[1].id]);
    const res = await reserve(b.auth, showtime.id, [seats[1].id, seats[2].id, seats[0].id]);
    expect(res.status).toBe(409);
    expect(res.body.error.details.seats.map((s: { id: number }) => s.id)).toEqual([seats[0].id, seats[1].id]);
    // Nothing from the failed request was kept.
    expect((await seatMap(showtime.id)).availableSeats).toBe(10);
  });

  it('validates: duplicates, >10 seats, empty list, seats from another hall, unknown showtime', async () => {
    const { showtime, seats } = await setup();
    const big = await makeHall(2, 6, 0, 0);
    const user = await makeUser();
    expect((await reserve(user.auth, showtime.id, [seats[0].id, seats[0].id])).status).toBe(400);
    expect((await reserve(user.auth, showtime.id, seats.slice(0, 11).map((s) => s.id))).status).toBe(400);
    expect((await reserve(user.auth, showtime.id, [])).status).toBe(400);
    const otherHall = await reserve(user.auth, showtime.id, [seats[0].id, big.seats[0].id]);
    expect(otherHall.status).toBe(400);
    expect(otherHall.body.error).toMatchObject({ code: 'INVALID_SEATS', details: { seatIds: [big.seats[0].id] } });
    expect((await reserve(user.auth, 999999, [seats[0].id])).status).toBe(404);
    expect((await request(server).post('/reservations').send({ showtimeId: showtime.id, seatIds: [seats[0].id] })).status).toBe(401);
  });

  it('rejects reserving for a showtime that has already started', async () => {
    const { showtime, seats } = await setup();
    await backdateShowtime(showtime.id);
    const user = await makeUser();
    const res = await reserve(user.auth, showtime.id, [seats[0].id]);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SHOWTIME_STARTED');
  });

  it('keeps price_paid when the base price later changes', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const res = await reserve(user.auth, showtime.id, [seats[0].id]);
    await pool.query(`UPDATE showtimes SET base_price = 999 WHERE id = $1`, [showtime.id]);
    const mine = await request(server).get('/reservations/me').set(user.auth);
    const r = mine.body.data.find((x: { id: number }) => x.id === res.body.reservation.id);
    expect(r.totalAmount).toBe(200);
    expect(r.seats[0].pricePaid).toBe(200);
  });
});

describe('cancelling', () => {
  it("rejects cancelling another user's reservation (403)", async () => {
    const { showtime, seats } = await setup();
    const owner = await makeUser();
    const other = await makeUser();
    const r = (await reserve(owner.auth, showtime.id, [seats[0].id])).body.reservation;
    const res = await request(server).delete(`/reservations/${r.id}`).set(other.auth);
    expect(res.status).toBe(403);
    expect((await seatMap(showtime.id)).availableSeats).toBe(11);
  });

  it('cancels your own reservation; the seat becomes available again and can be rebooked', async () => {
    const { showtime, seats } = await setup();
    const owner = await makeUser();
    const r = (await reserve(owner.auth, showtime.id, [seats[3].id, seats[7].id])).body.reservation;

    const res = await request(server).delete(`/reservations/${r.id}`).set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body.reservation.status).toBe('cancelled');
    expect(res.body.reservation.cancelledAt).not.toBeNull();
    expect(res.body.reservation.seats.every((s: { status: string }) => s.status === 'cancelled')).toBe(true);

    const map = await seatMap(showtime.id);
    expect(map.availableSeats).toBe(12);
    expect(map.seats.find((s: Seat) => s.id === seats[3].id).status).toBe('available');

    const someoneElse = await makeUser();
    expect((await reserve(someoneElse.auth, showtime.id, [seats[3].id])).status).toBe(201);
    expect((await request(server).delete(`/reservations/${r.id}`).set(owner.auth)).status).toBe(409); // already cancelled
  });

  it('rejects cancelling a reservation for a showtime that has started', async () => {
    const { showtime, seats } = await setup();
    const owner = await makeUser();
    const r = (await reserve(owner.auth, showtime.id, [seats[0].id])).body.reservation;
    await backdateShowtime(showtime.id);
    const res = await request(server).delete(`/reservations/${r.id}`).set(owner.auth);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SHOWTIME_STARTED');
    expect((await request(server).delete('/reservations/999999').set(owner.auth)).status).toBe(404);
  });
});

describe('GET /reservations/me', () => {
  it('filters by scope and only shows your own reservations', async () => {
    const user = await makeUser();
    const soon = await setup(24);
    const later = await setup(72);
    const old = await setup(96);
    const a = (await reserve(user.auth, soon.showtime.id, [soon.seats[0].id])).body.reservation;
    const b = (await reserve(user.auth, later.showtime.id, [later.seats[0].id])).body.reservation;
    const c = (await reserve(user.auth, old.showtime.id, [old.seats[0].id])).body.reservation;
    await backdateShowtime(old.showtime.id);
    const stranger = await makeUser();
    await reserve(stranger.auth, soon.showtime.id, [soon.seats[1].id]);

    const ids = async (scope?: string) =>
      (await request(server).get('/reservations/me').set(user.auth).query(scope ? { scope } : {})).body.data.map(
        (r: { id: number }) => r.id,
      );
    expect(await ids('upcoming')).toEqual([a.id, b.id]);
    expect(await ids('past')).toEqual([c.id]);
    expect((await ids()).sort()).toEqual([a.id, b.id, c.id].sort());
    expect((await request(server).get('/reservations/me').set(user.auth).query({ scope: 'soon' })).status).toBe(400);
  });
});
