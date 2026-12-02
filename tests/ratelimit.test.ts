import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';

// Each test file gets its own module registry, so this low limit only applies here.
// vi.hoisted runs before the imports below, i.e. before config is read.
vi.hoisted(() => {
  process.env.AUTH_RATE_LIMIT_MAX = '3';
});
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';

afterAll(() => pool.end());

describe('auth rate limiting', () => {
  it('returns 429 in the standard error shape once the limit is hit', async () => {
    const app = createApp();
    const attempt = () => request(app).post('/auth/login').send({ email: 'nobody@test.dev', password: 'whatever1' });
    for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(401);
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.headers['ratelimit-policy']).toBeDefined();
  });
});
