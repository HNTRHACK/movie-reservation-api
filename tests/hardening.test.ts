import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { upsertAdmin } from '../src/db/seed-admin';
import { config } from '../src/config';
import { hoursFromNow, makeHall, makeMovie, makeShowtime, makeUser, uniq } from './helpers';

const app = createApp();
let admin: Awaited<ReturnType<typeof makeUser>>;
beforeAll(async () => {
  admin = await makeUser('admin');
});
afterAll(() => pool.end());

describe('request hardening', () => {
  it('returns 400 for malformed JSON and 413 for oversized bodies, in the standard error shape', async () => {
    const bad = await request(app).post('/auth/login').set('Content-Type', 'application/json').send('{"email": ');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('BAD_REQUEST');

    const big = await request(app)
      .post('/auth/login')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ email: 'a@b.co', password: 'x'.repeat(200_000) }));
    expect(big.status).toBe(413);
    expect(big.body.error).toBeDefined();
  });

  it('never returns 500 for garbage ids or query params', async () => {
    const paths = [
      '/movies/1.5', '/movies/99999999999', '/movies?page=0', '/movies?limit=abc',
      '/showtimes?date=2026-02-30', '/showtimes?movieId=x', '/showtimes/0/seats',
    ];
    for (const p of paths) {
      const res = await request(app).get(p);
      expect([400, 404], p).toContain(res.status);
    }
    const res = await request(app).get('/admin/reports/occupancy?from=2026-01-01&tz=Not/AZone').set(admin.auth);
    expect(res.status).toBe(400);
  });

  it('sends security headers (helmet) and CORS headers', async () => {
    const res = await request(app).get('/health').set('Origin', 'https://example.org');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });
});

describe('movie updates', () => {
  it('PATCH leaves omitted fields (genres, description) untouched', async () => {
    const genre = (await request(app).post('/admin/genres').set(admin.auth).send({ name: uniq('Mystery') })).body.genre;
    const movie = (
      await request(app)
        .post('/admin/movies')
        .set(admin.auth)
        .send({ title: 'Keep', description: 'Original', durationMinutes: 90, genreIds: [genre.id] })
    ).body.movie;
    const res = await request(app).patch(`/admin/movies/${movie.id}`).set(admin.auth).send({ title: 'Renamed' });
    expect(res.body.movie).toMatchObject({ title: 'Renamed', description: 'Original', genres: [{ id: genre.id }] });
  });

  it('changing duration recomputes future showtimes ends_at, and refuses a change that would overlap', async () => {
    const movie = await makeMovie(60); // slot = 75 min
    const hall = await makeHall();
    const start = hoursFromNow(24 * 40);
    const st = await makeShowtime(movie.id, hall.id, start);
    const next = await makeShowtime(movie.id, hall.id, new Date(start.getTime() + 120 * 60_000));

    const ok = await request(app).patch(`/admin/movies/${movie.id}`).set(admin.auth).send({ durationMinutes: 100 });
    expect(ok.status).toBe(200);
    const { rows } = await pool.query(`SELECT ends_at FROM showtimes WHERE id = $1`, [st.id]);
    expect(rows[0].ends_at.getTime() - start.getTime()).toBe(115 * 60_000);

    const clash = await request(app).patch(`/admin/movies/${movie.id}`).set(admin.auth).send({ durationMinutes: 110 });
    expect(clash.status).toBe(409);
    const after = await pool.query(`SELECT duration_minutes FROM movies WHERE id = $1`, [movie.id]);
    expect(after.rows[0].duration_minutes).toBe(100); // whole update rolled back
    expect(next.id).toBeTypeOf('number');
  });
});

describe('seed:admin', () => {
  it('creates the env-configured admin, and promotes/reset it when the email already exists', async () => {
    const first = await upsertAdmin();
    await pool.query(`UPDATE users SET role = 'user' WHERE id = $1`, [first.id]);
    const again = await upsertAdmin();
    expect(again.id).toBe(first.id);
    const login = await request(app).post('/auth/login').send({ email: config.ADMIN_EMAIL, password: config.ADMIN_PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.user.role).toBe('admin');
  });
});
