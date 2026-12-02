import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { hoursFromNow, makeHall, makeShowtime, makeUser, uniq } from './helpers';

const app = createApp();
let admin: Awaited<ReturnType<typeof makeUser>>;
beforeAll(async () => {
  admin = await makeUser('admin');
});
afterAll(() => pool.end());

describe('genres', () => {
  it('admin creates, renames and deletes a genre; duplicates are 409; public lists it', async () => {
    const name = uniq('Noir');
    const created = await request(app).post('/admin/genres').set(admin.auth).send({ name });
    expect(created.status).toBe(201);
    const dup = await request(app).post('/admin/genres').set(admin.auth).send({ name: name.toUpperCase() });
    expect(dup.status).toBe(409);

    const list = await request(app).get('/genres');
    expect(list.status).toBe(200);
    expect(list.body.data.map((g: { name: string }) => g.name)).toContain(name);
    expect(list.body.pagination).toMatchObject({ page: 1 });

    const renamed = await request(app)
      .patch(`/admin/genres/${created.body.genre.id}`)
      .set(admin.auth)
      .send({ name: `${name}-2` });
    expect(renamed.body.genre.name).toBe(`${name}-2`);
    expect((await request(app).delete(`/admin/genres/${created.body.genre.id}`).set(admin.auth)).status).toBe(204);
  });
});

describe('movies', () => {
  let genreId: number;
  let genreName: string;
  let movieId: number;
  const title = uniq('Zebra 100% Story');

  it('admin creates a movie with genres', async () => {
    genreName = uniq('Western');
    genreId = (await request(app).post('/admin/genres').set(admin.auth).send({ name: genreName })).body.genre.id;
    const res = await request(app)
      .post('/admin/movies')
      .set(admin.auth)
      .send({ title, durationMinutes: 110, rating: 'UA', releaseDate: '2026-01-15', genreIds: [genreId] });
    expect(res.status).toBe(201);
    expect(res.body.movie).toMatchObject({
      title,
      durationMinutes: 110,
      releaseDate: '2026-01-15',
      genres: [{ id: genreId, name: genreName }],
    });
    movieId = res.body.movie.id;
  });

  it('rejects invalid movie input and unknown genre ids with 400', async () => {
    const neg = await request(app).post('/admin/movies').set(admin.auth).send({ title: 'x', durationMinutes: -5 });
    expect(neg.status).toBe(400);
    const badGenre = await request(app)
      .post('/admin/movies')
      .set(admin.auth)
      .send({ title: 'x', durationMinutes: 90, genreIds: [999999] });
    expect(badGenre.status).toBe(400);
  });

  it('lists with genre (name or id) and search filters, escaping LIKE wildcards, paginated', async () => {
    const byName = await request(app).get('/movies').query({ genre: genreName.toLowerCase() });
    expect(byName.body.data.map((m: { id: number }) => m.id)).toEqual([movieId]);
    const byId = await request(app).get('/movies').query({ genre: String(genreId) });
    expect(byId.body.data).toHaveLength(1);
    const search = await request(app).get('/movies').query({ search: '100% story' });
    expect(search.body.data.map((m: { id: number }) => m.id)).toContain(movieId);
    const literal = await request(app).get('/movies').query({ search: '%' });
    expect(literal.body.data.every((m: { title: string }) => m.title.includes('%'))).toBe(true);

    const page = await request(app).get('/movies').query({ limit: 1, page: 1 });
    expect(page.body.data).toHaveLength(1);
    expect(page.body.pagination).toMatchObject({ page: 1, limit: 1 });
    expect(page.body.pagination.total).toBeGreaterThanOrEqual(1);
    expect((await request(app).get('/movies').query({ limit: 1000 })).status).toBe(400);
  });

  it('gets one movie; bad ids are 400, missing are 404', async () => {
    expect((await request(app).get(`/movies/${movieId}`)).body.movie.title).toBe(title);
    expect((await request(app).get('/movies/abc')).status).toBe(400);
    expect((await request(app).get('/movies/-1')).status).toBe(400);
    expect((await request(app).get('/movies/999999')).status).toBe(404);
  });

  it('patches fields, keeps omitted ones, clears explicit nulls', async () => {
    const res = await request(app)
      .patch(`/admin/movies/${movieId}`)
      .set(admin.auth)
      .send({ rating: null, durationMinutes: 120 });
    expect(res.status).toBe(200);
    expect(res.body.movie).toMatchObject({ title, rating: null, durationMinutes: 120, releaseDate: '2026-01-15' });
  });

  it('refuses to delete a movie with future confirmed reservations (409), soft-deletes otherwise', async () => {
    const hall = await makeHall();
    const st = await makeShowtime(movieId, hall.id, hoursFromNow(48));
    const user = await makeUser();
    const { rows } = await pool.query(
      `INSERT INTO reservations (user_id, showtime_id) VALUES ($1, $2) RETURNING id`,
      [user.id, st.id],
    );
    await pool.query(`INSERT INTO reservation_seats (reservation_id, showtime_id, seat_id) VALUES ($1, $2, $3)`, [
      rows[0].id,
      st.id,
      hall.seats[0].id,
    ]);

    const blocked = await request(app).delete(`/admin/movies/${movieId}`).set(admin.auth);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details.showtimeIds).toEqual([st.id]);

    await pool.query(`UPDATE reservations SET status = 'cancelled' WHERE id = $1`, [rows[0].id]);
    expect((await request(app).delete(`/admin/movies/${movieId}`).set(admin.auth)).status).toBe(204);
    expect((await request(app).get(`/movies/${movieId}`)).status).toBe(404);
    const adminView = await request(app).get(`/admin/movies/${movieId}`).set(admin.auth);
    expect(adminView.body.movie.deletedAt).not.toBeNull();
    // Its future showtime was cancelled along with it.
    const st2 = await pool.query(`SELECT status FROM showtimes WHERE id = $1`, [st.id]);
    expect(st2.rows[0].status).toBe('cancelled');
  });
});

describe('halls', () => {
  it('creates a hall and auto-generates typed seats', async () => {
    const name = uniq('Hall');
    const res = await request(app)
      .post('/admin/halls')
      .set(admin.auth)
      .send({ name, totalRows: 5, seatsPerRow: 8, premiumRows: 2, reclinerRows: 1 });
    expect(res.status).toBe(201);
    expect(res.body.hall).toMatchObject({ name, capacity: 40, seatCounts: { regular: 16, premium: 16, recliner: 8 } });
    const rows = new Set(res.body.hall.seats.map((s: { row: string }) => s.row));
    expect([...rows]).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(res.body.hall.seats.find((s: { row: string }) => s.row === 'E').type).toBe('recliner');
    expect(res.body.hall.seats.find((s: { row: string }) => s.row === 'C').type).toBe('premium');

    const dup = await request(app).post('/admin/halls').set(admin.auth).send({ name, totalRows: 1, seatsPerRow: 1 });
    expect(dup.status).toBe(409);
    const tooMany = await request(app)
      .post('/admin/halls')
      .set(admin.auth)
      .send({ name: 'x', totalRows: 2, seatsPerRow: 1, premiumRows: 2, reclinerRows: 1 });
    expect(tooMany.status).toBe(400);

    const list = await request(app).get('/admin/halls').set(admin.auth).query({ limit: 1 });
    expect(list.body.data).toHaveLength(1);
    expect(list.body.pagination.total).toBeGreaterThanOrEqual(1);
    const one = await request(app).get(`/admin/halls/${res.body.hall.id}`).set(admin.auth);
    expect(one.body.hall).toMatchObject({ name, capacity: 40 });

    const seat = res.body.hall.seats[0];
    const retype = await request(app)
      .patch(`/admin/halls/${res.body.hall.id}/seats/${seat.id}`)
      .set(admin.auth)
      .send({ type: 'premium' });
    expect(retype.body.seat.type).toBe('premium');
  });

  it('deletes an unused hall, refuses one with showtimes (409)', async () => {
    const unused = await makeHall();
    expect((await request(app).delete(`/admin/halls/${unused.id}`).set(admin.auth)).status).toBe(204);
    const used = await makeHall();
    const movie = (await request(app).post('/admin/movies').set(admin.auth).send({ title: 'H', durationMinutes: 60 }))
      .body.movie;
    await makeShowtime(movie.id, used.id, hoursFromNow(30));
    const res = await request(app).delete(`/admin/halls/${used.id}`).set(admin.auth);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IN_USE');
  });
});
