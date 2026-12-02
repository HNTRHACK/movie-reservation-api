import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { hoursFromNow, makeHall, makeMovie, makeUser } from './helpers';

const app = createApp();
let admin: Awaited<ReturnType<typeof makeUser>>;
beforeAll(async () => {
  admin = await makeUser('admin');
});
afterAll(() => pool.end());

/** Local calendar date (YYYY-MM-DD) in a time zone, `days` from today. */
const localDate = (days: number, timeZone = 'Asia/Kolkata') =>
  new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(Date.now() + days * 86_400_000));

const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

const create = (body: object) => request(app).post('/admin/showtimes').set(admin.auth).send(body);

describe('admin showtimes', () => {
  it('computes ends_at server-side as start + duration + 15 min', async () => {
    const movie = await makeMovie(120);
    const hall = await makeHall();
    const startsAt = hoursFromNow(24 * 20).toISOString();
    const res = await create({ movieId: movie.id, hallId: hall.id, startsAt, basePrice: 250, endsAt: '2000-01-01T00:00:00Z' });
    expect(res.status).toBe(201);
    expect(new Date(res.body.showtime.endsAt).getTime() - new Date(startsAt).getTime()).toBe(135 * 60_000);
    expect(res.body.showtime).toMatchObject({ basePrice: 250, status: 'scheduled', capacity: 12, seatsSold: 0 });
  });

  it('rejects an overlapping showtime in the same hall (409) but allows the same time in another hall', async () => {
    const movie = await makeMovie(100);
    const hallA = await makeHall();
    const hallB = await makeHall();
    const start = hoursFromNow(24 * 21);
    const first = await create({ movieId: movie.id, hallId: hallA.id, startsAt: start.toISOString(), basePrice: 100 });
    expect(first.status).toBe(201);

    const overlapping = new Date(start.getTime() + 60 * 60_000).toISOString(); // inside 115-min window
    const clash = await create({ movieId: movie.id, hallId: hallA.id, startsAt: overlapping, basePrice: 100 });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('SHOWTIME_OVERLAP');
    expect(clash.body.error.details.conflicts.map((c: { id: number }) => c.id)).toEqual([first.body.showtime.id]);

    // Inside the 15-minute cleaning buffer still clashes; exactly at ends_at does not.
    const inBuffer = new Date(start.getTime() + 110 * 60_000).toISOString();
    expect((await create({ movieId: movie.id, hallId: hallA.id, startsAt: inBuffer, basePrice: 100 })).status).toBe(409);
    const backToBack = new Date(start.getTime() + 115 * 60_000).toISOString();
    expect((await create({ movieId: movie.id, hallId: hallA.id, startsAt: backToBack, basePrice: 100 })).status).toBe(201);

    const otherHall = await create({ movieId: movie.id, hallId: hallB.id, startsAt: start.toISOString(), basePrice: 100 });
    expect(otherHall.status).toBe(201);
  });

  it('validates input: past start, unknown movie/hall, bad price', async () => {
    const movie = await makeMovie();
    const hall = await makeHall();
    const past = await create({ movieId: movie.id, hallId: hall.id, startsAt: hoursFromNow(-1).toISOString(), basePrice: 1 });
    expect(past.status).toBe(400);
    const future = hoursFromNow(24 * 22).toISOString();
    expect((await create({ movieId: 999999, hallId: hall.id, startsAt: future, basePrice: 1 })).status).toBe(400);
    expect((await create({ movieId: movie.id, hallId: 999999, startsAt: future, basePrice: 1 })).status).toBe(400);
    expect((await create({ movieId: movie.id, hallId: hall.id, startsAt: future, basePrice: -1 })).status).toBe(400);
    expect((await create({ movieId: movie.id, hallId: hall.id, startsAt: 'tomorrow', basePrice: 1 })).status).toBe(400);
  });

  it('updates a showtime (overlap still enforced) and cancels it via DELETE, freeing the slot', async () => {
    const movie = await makeMovie(60);
    const hall = await makeHall();
    const t = hoursFromNow(24 * 23);
    const a = (await create({ movieId: movie.id, hallId: hall.id, startsAt: t.toISOString(), basePrice: 100 })).body.showtime;
    const later = new Date(t.getTime() + 3 * 3600_000);
    const b = (await create({ movieId: movie.id, hallId: hall.id, startsAt: later.toISOString(), basePrice: 100 })).body.showtime;

    const moved = await request(app).patch(`/admin/showtimes/${b.id}`).set(admin.auth).send({ startsAt: new Date(t.getTime() + 30 * 60_000).toISOString() });
    expect(moved.status).toBe(409);
    const repriced = await request(app).patch(`/admin/showtimes/${b.id}`).set(admin.auth).send({ basePrice: 180 });
    expect(repriced.body.showtime.basePrice).toBe(180);

    expect((await request(app).delete(`/admin/showtimes/${a.id}`).set(admin.auth)).status).toBe(204);
    expect((await request(app).get(`/admin/showtimes/${a.id}`).set(admin.auth)).body.showtime.status).toBe('cancelled');
    // The cancelled slot can be reused.
    expect((await create({ movieId: movie.id, hallId: hall.id, startsAt: t.toISOString(), basePrice: 100 })).status).toBe(201);
  });

  it('refuses to delete a showtime with confirmed reservations (409)', async () => {
    const movie = await makeMovie();
    const hall = await makeHall();
    const st = (await create({ movieId: movie.id, hallId: hall.id, startsAt: hoursFromNow(24 * 24).toISOString(), basePrice: 100 })).body.showtime;
    const user = await makeUser();
    const { rows } = await pool.query(`INSERT INTO reservations (user_id, showtime_id) VALUES ($1, $2) RETURNING id`, [user.id, st.id]);
    await pool.query(`INSERT INTO reservation_seats (reservation_id, showtime_id, seat_id) VALUES ($1, $2, $3)`, [rows[0].id, st.id, hall.seats[0].id]);
    const res = await request(app).delete(`/admin/showtimes/${st.id}`).set(admin.auth);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SHOWTIME_HAS_RESERVATIONS');
  });

  it('lists showtimes for admins with filters', async () => {
    const movie = await makeMovie();
    const hall = await makeHall();
    await create({ movieId: movie.id, hallId: hall.id, startsAt: hoursFromNow(24 * 25).toISOString(), basePrice: 100 });
    const res = await request(app).get('/admin/showtimes').set(admin.auth).query({ movieId: movie.id });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ movieId: movie.id, hallId: hall.id });
    expect((await request(app).get('/admin/showtimes').set(admin.auth).query({ from: '2026-02-02', to: '2026-02-01' })).status).toBe(400);
  });
});

describe('GET /showtimes by date', () => {
  it('groups showtimes by movie for a local date, honouring the tz param', async () => {
    const movie = await makeMovie(90);
    const hall = await makeHall();
    // 00:30 IST on day+2 is 19:00 UTC on day+1.
    const day = localDate(2);
    const late = await create({ movieId: movie.id, hallId: hall.id, startsAt: `${day}T00:30:00+05:30`, basePrice: 100 });
    const evening = await create({ movieId: movie.id, hallId: hall.id, startsAt: `${day}T19:00:00+05:30`, basePrice: 120 });
    expect(late.status).toBe(201);
    expect(evening.status).toBe(201);

    const ist = await request(app).get('/showtimes').query({ date: day, movieId: movie.id });
    expect(ist.status).toBe(200);
    expect(ist.body).toMatchObject({ date: day, timeZone: 'Asia/Kolkata' });
    expect(ist.body.data).toHaveLength(1);
    expect(ist.body.data[0].id).toBe(movie.id);
    expect(ist.body.data[0].showtimes.map((s: { id: number }) => s.id)).toEqual([late.body.showtime.id, evening.body.showtime.id]);
    expect(ist.body.data[0].showtimes[0]).toMatchObject({ availableSeats: 12, capacity: 12, bookable: true });

    const utcPrevDay = await request(app).get('/showtimes').query({ date: dayBefore(day), movieId: movie.id, tz: 'UTC' });
    // In UTC the 00:30 IST show falls on the previous calendar day.
    const ids = utcPrevDay.body.data.flatMap((m: { showtimes: { id: number }[] }) => m.showtimes.map((s) => s.id));
    expect(ids).toContain(late.body.showtime.id);
    expect(ids).not.toContain(evening.body.showtime.id);
  });

  it('excludes cancelled showtimes and validates date/tz', async () => {
    const movie = await makeMovie();
    const hall = await makeHall();
    const day = localDate(3);
    const st = await create({ movieId: movie.id, hallId: hall.id, startsAt: `${day}T15:00:00+05:30`, basePrice: 100 });
    await request(app).delete(`/admin/showtimes/${st.body.showtime.id}`).set(admin.auth);
    const res = await request(app).get('/showtimes').query({ date: day, movieId: movie.id });
    expect(res.body.data).toEqual([]);
    expect((await request(app).get('/showtimes').query({ date: '2026-13-45' })).status).toBe(400);
    expect((await request(app).get('/showtimes').query({ tz: 'Mars/Olympus' })).status).toBe(400);
  });
});
