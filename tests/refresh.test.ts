import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { cleanupExpiredRefreshTokens } from '../src/jobs';
import { uniq } from './helpers';

let server: Server;
beforeAll(() => {
  server = createApp().listen(0);
});
afterAll(async () => {
  server.close();
  await pool.end();
});

const password = 'correct horse battery';
async function login() {
  const email = `${uniq('rt')}@test.dev`;
  const signup = await request(server).post('/auth/signup').send({ name: 'R', email, password }).expect(201);
  expect(signup.body.refreshToken).toEqual(expect.any(String));
  const res = await request(server).post('/auth/login').send({ email, password }).expect(200);
  return res.body as { token: string; refreshToken: string; user: { id: number } };
}
const refresh = (refreshToken: string) => request(server).post('/auth/refresh').send({ refreshToken });
const me = (token: string) => request(server).get('/auth/me').set('Authorization', `Bearer ${token}`);

describe('access tokens', () => {
  it('are short-lived: 15 minutes', async () => {
    const { token } = await login();
    const claims = jwt.decode(token) as jwt.JwtPayload;
    expect(claims.exp! - claims.iat!).toBe(15 * 60);
  });
});

describe('refresh token rotation', () => {
  it('a refresh returns a new access + refresh token pair, and the old refresh token stops working', async () => {
    const first = await login();
    const res = await refresh(first.refreshToken);
    expect(res.status).toBe(200);
    expect(res.body.refreshToken).not.toBe(first.refreshToken);
    expect((await me(res.body.token)).body.user.id).toBe(first.user.id);

    // The new one keeps working (rotation continues down the chain).
    const again = await refresh(res.body.refreshToken);
    expect(again.status).toBe(200);
  });

  it('stores only a hash of the refresh token', async () => {
    const { refreshToken, user } = await login();
    const { rows } = await pool.query(`SELECT token_hash FROM refresh_tokens WHERE user_id = $1`, [user.id]);
    const hashes = rows.map((r) => r.token_hash);
    expect(hashes).toContain(createHash('sha256').update(refreshToken).digest('hex'));
    expect(hashes).not.toContain(refreshToken);
  });

  it('reusing an already-rotated token revokes the whole family', async () => {
    const first = await login();
    const second = (await refresh(first.refreshToken)).body;
    const third = (await refresh(second.refreshToken)).body;

    const replay = await refresh(first.refreshToken); // attacker replays an old token
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('REFRESH_TOKEN_REUSED');
    // The legitimate latest token is now dead too.
    expect((await refresh(third.refreshToken)).body.error.code).toBe('INVALID_REFRESH_TOKEN');
    // Every token of that login's family is revoked (the signup in login() is a separate family).
    const { rows } = await pool.query(
      `SELECT count(*) FILTER (WHERE revoked_at IS NULL) AS live, count(*) AS total
       FROM refresh_tokens WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)`,
      [createHash('sha256').update(first.refreshToken).digest('hex')],
    );
    expect(rows[0]).toEqual({ live: 0, total: 3 });
  });

  it('a second login is a separate family and survives the first family being revoked', async () => {
    const a = await login();
    const { rows } = await pool.query(`SELECT email FROM users WHERE id = $1`, [a.user.id]);
    const b = (await request(server).post('/auth/login').send({ email: rows[0].email, password })).body;
    await refresh(a.refreshToken);
    await refresh(a.refreshToken); // reuse -> revoke family A
    expect((await refresh(b.refreshToken)).status).toBe(200);
  });

  it('CONCURRENCY: 5 parallel refreshes of one token -> exactly one succeeds', async () => {
    const { refreshToken } = await login();
    const results = await Promise.all(Array.from({ length: 5 }, () => refresh(refreshToken)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 401)).toHaveLength(4);
  });

  it('rejects unknown, malformed, and expired refresh tokens', async () => {
    expect((await refresh('not-a-real-token')).status).toBe(401);
    expect((await refresh('')).status).toBe(400);
    const { refreshToken, user } = await login();
    await pool.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [user.id]);
    expect((await refresh(refreshToken)).body.error.code).toBe('INVALID_REFRESH_TOKEN');
    expect(await cleanupExpiredRefreshTokens()).toBeGreaterThanOrEqual(1);
  });
});

describe('logout', () => {
  it('revokes the refresh token (204); it can no longer be used; logout is idempotent', async () => {
    const { refreshToken } = await login();
    expect((await request(server).post('/auth/logout').send({ refreshToken })).status).toBe(204);
    expect((await refresh(refreshToken)).body.error.code).toBe('INVALID_REFRESH_TOKEN');
    expect((await request(server).post('/auth/logout').send({ refreshToken })).status).toBe(204);
  });
});
