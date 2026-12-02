import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { makeHall, makeMovie, makeShowtime, makeUser } from './helpers';

const app = createApp();
afterAll(() => pool.end());

// Two local (IST) days far enough ahead that no other test file has showtimes on them.
const localDate = (days: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + days * 86_400_000));
const D1 = localDate(200);
const D2 = localDate(201);

let admin: Awaited<ReturnType<typeof makeUser>>;
let movieX: { id: number; title: string };
let movieY: { id: number; title: string };
let hallA: Awaited<ReturnType<typeof makeHall>>;
let hallB: Awaited<ReturnType<typeof makeHall>>;
let st1: { id: number };
let st2: { id: number };
let st3: { id: number };

/*
 * Scenario (hand-computed expectations):
 *   st1: X in hall A (3x4: A regular, B premium, C recliner), D1 18:00, base 100 -> A1 100 + B1 150 + C1 200 = 450
 *   st2: Y in hall B (2x5 regular),                            D1 20:00, base 200 -> 4 seats x 200        = 800
 *   st3: X in hall B,                                         D2 12:00, base 150 -> 1 seat               = 150
 *        plus one more st3 booking (150) that is paid, then cancelled and refunded (gross yes, net no)
 *        plus one st2 booking that is never paid (must not count at all)
 *   Net revenue 1400 over 8 tickets; gross captured 1550, refunds 150.
 */
beforeAll(async () => {
  admin = await makeUser('admin');
  movieX = await makeMovie(100);
  movieY = await makeMovie(100);
  hallA = await makeHall(3, 4, 1, 1);
  hallB = await makeHall(2, 5, 0, 0);
  st1 = await makeShowtime(movieX.id, hallA.id, new Date(`${D1}T18:00:00+05:30`), 100);
  st2 = await makeShowtime(movieY.id, hallB.id, new Date(`${D1}T20:00:00+05:30`), 200);
  st3 = await makeShowtime(movieX.id, hallB.id, new Date(`${D2}T12:00:00+05:30`), 150);

  const [u1, u2, u3] = await Promise.all([makeUser(), makeUser(), makeUser()]);
  const book = (auth: Record<string, string>, showtimeId: number, seatIds: number[]) =>
    request(app).post('/reservations').set(auth).send({ showtimeId, seatIds }).expect(201);
  const bookAndPay = async (auth: Record<string, string>, showtimeId: number, seatIds: number[]) => {
    const r = await book(auth, showtimeId, seatIds);
    await request(app).post(`/reservations/${r.body.reservation.id}/pay`).set(auth).send({}).expect(200);
    return r.body.reservation.id as number;
  };
  await bookAndPay(u1.auth, st1.id, [hallA.seats[0].id, hallA.seats[4].id, hallA.seats[8].id]);
  await bookAndPay(u2.auth, st2.id, hallB.seats.slice(0, 4).map((s) => s.id));
  await book(u2.auth, st2.id, [hallB.seats[9].id]); // never paid
  await bookAndPay(u3.auth, st3.id, [hallB.seats[0].id]);
  const refunded = await bookAndPay(u3.auth, st3.id, [hallB.seats[1].id]);
  await request(app).delete(`/reservations/${refunded}`).set(u3.auth).expect(200);
});

const get = (path: string, query: Record<string, string | number> = {}) =>
  request(app).get(`/admin/reports/${path}`).set(admin.auth).query(query);

describe('revenue report', () => {
  it('counts only captured payments minus refunds (in range, and overall against the payments table)', async () => {
    const inRange = await get('revenue', { from: D1, to: D2 });
    expect(inRange.status).toBe(200);
    expect(inRange.body.totals).toEqual({ tickets: 8, reservations: 3, grossRevenue: 1550, refunds: 150, revenue: 1400 });

    const { rows } = await pool.query(
      `SELECT (SELECT coalesce(sum(amount), 0) FROM payments WHERE status = 'captured')
            - (SELECT coalesce(sum(amount), 0) FROM refunds WHERE status = 'succeeded') AS net`,
    );
    const overall = await get('revenue');
    expect(overall.body.totals.revenue).toBeCloseTo(rows[0].net, 2);
    const groupsSum = overall.body.data.reduce((acc: number, r: { revenue: number }) => acc + r.revenue, 0);
    expect(groupsSum).toBeCloseTo(rows[0].net, 2);
  });

  it('groups by day with gross, refunds, share and running total', async () => {
    const res = await get('revenue', { from: D1, to: D2, groupBy: 'day' });
    expect(res.body.data).toEqual([
      { key: D1, label: D1, tickets: 7, reservations: 2, grossRevenue: 1250, refunds: 0, revenue: 1250, rank: 1, sharePct: 89.29, cumulativeRevenue: 1250 },
      { key: D2, label: D2, tickets: 1, reservations: 1, grossRevenue: 300, refunds: 150, revenue: 150, rank: 2, sharePct: 10.71, cumulativeRevenue: 1400 },
    ]);
  });

  it('groups by movie and hall, ranked by revenue', async () => {
    const byMovie = await get('revenue', { from: D1, to: D2, groupBy: 'movie' });
    expect(byMovie.body.data.map((r: { key: number; revenue: number; rank: number }) => [r.key, r.revenue, r.rank])).toEqual([
      [movieY.id, 800, 1],
      [movieX.id, 600, 2],
    ]);
    const byHall = await get('revenue', { from: D1, to: D2, groupBy: 'hall' });
    expect(byHall.body.data.map((r: { key: number; revenue: number }) => [r.key, r.revenue])).toEqual([
      [hallB.id, 950],
      [hallA.id, 450],
    ]);
  });

  it('respects the local-day range and validates params', async () => {
    expect((await get('revenue', { from: D2, to: D2 })).body.totals.revenue).toBe(150);
    expect((await get('revenue', { groupBy: 'week' })).status).toBe(400);
    expect((await get('revenue', { from: D2, to: D1 })).status).toBe(400);
    expect((await get('revenue', { from: 'yesterday' })).status).toBe(400);
  });
});

describe('occupancy report', () => {
  it('reports capacity, seats sold, occupancy % and revenue per showtime, plus a summary', async () => {
    const res = await get('occupancy', { from: D1, to: D2 });
    expect(res.status).toBe(200);
    expect(res.body.data.map((r: { showtimeId: number; capacity: number; seatsSold: number; occupancyPct: number; revenue: number }) =>
      [r.showtimeId, r.capacity, r.seatsSold, r.occupancyPct, r.revenue],
    )).toEqual([
      [st1.id, 12, 3, 25, 450],
      [st2.id, 10, 4, 40, 800],
      [st3.id, 10, 1, 10, 150],
    ]);
    expect(res.body.summary).toEqual({ showtimes: 3, capacity: 32, seatsSold: 8, occupancyPct: 25, revenue: 1400 });
    expect(res.body.pagination).toMatchObject({ total: 3 });

    const page2 = await get('occupancy', { from: D1, to: D2, limit: 2, page: 2 });
    expect(page2.body.data.map((r: { showtimeId: number }) => r.showtimeId)).toEqual([st3.id]);
  });
});

describe('top movies report', () => {
  it('ranks movies by revenue with tickets, showtimes and occupancy', async () => {
    const res = await get('top-movies', { from: D1, to: D2 });
    expect(res.body.data).toEqual([
      { rank: 1, movieId: movieY.id, title: movieY.title, showtimes: 1, tickets: 4, revenue: 800, occupancyPct: 40, revenueSharePct: 57.14 },
      { rank: 2, movieId: movieX.id, title: movieX.title, showtimes: 2, tickets: 4, revenue: 600, occupancyPct: 18.18, revenueSharePct: 42.86 },
    ]);
    const top1 = await get('top-movies', { from: D1, to: D2, limit: 1 });
    expect(top1.body.data.map((r: { movieId: number }) => r.movieId)).toEqual([movieY.id]);
  });
});

describe('admin reservations', () => {
  it('filters by movie, status, showtime and date range', async () => {
    const list = (query: Record<string, string | number>) =>
      request(app).get('/admin/reservations').set(admin.auth).query(query);
    const byMovie = await list({ movieId: movieX.id });
    expect(byMovie.status).toBe(200);
    expect(byMovie.body.pagination.total).toBe(3);
    expect(byMovie.body.data[0].user).toMatchObject({ id: expect.any(Number), email: expect.any(String) });

    expect((await list({ movieId: movieX.id, status: 'cancelled' })).body.pagination.total).toBe(1);
    expect((await list({ showtimeId: st2.id })).body.pagination.total).toBe(2);
    expect((await list({ showtimeId: st2.id, status: 'pending_payment' })).body.pagination.total).toBe(1);
    expect((await list({ from: D2, to: D2, movieId: movieX.id })).body.pagination.total).toBe(2);
    expect((await list({ status: 'pending' })).status).toBe(400);
  });

  it('is admin-only', async () => {
    const user = await makeUser();
    expect((await request(app).get('/admin/reservations').set(user.auth)).status).toBe(403);
    expect((await request(app).get('/admin/reports/revenue').set(user.auth)).status).toBe(403);
    expect((await request(app).get('/admin/reports/revenue')).status).toBe(401);
  });
});
