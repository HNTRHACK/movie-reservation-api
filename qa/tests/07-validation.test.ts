import { describe, it, expect, beforeAll } from 'vitest';
import { apiRequest, loginAdmin, signupUser } from './helpers/client.js';

describe('Input Validation (400, never 500)', () => {
  let adminToken: string;
  let userToken: string;

  beforeAll(async () => {
    const admin = await loginAdmin();
    adminToken = admin.token;
    const user = await signupUser();
    userToken = user.token!;
  });

  it('returns 400 (never 500) for invalid UUIDs / IDs', async () => {
    const r1 = await apiRequest('GET', '/movies/not-a-valid-uuid');
    expect([400, 404]).toContain(r1.status);
    expect(r1.status).not.toBe(500);

    const r2 = await apiRequest('GET', '/showtimes/not-a-valid-uuid/seats');
    expect([400, 404]).toContain(r2.status);
    expect(r2.status).not.toBe(500);

    const r3 = await apiRequest('DELETE', '/reservations/not-a-valid-uuid', { token: userToken });
    expect([400, 404]).toContain(r3.status);
    expect(r3.status).not.toBe(500);
  });

  it('returns 400 for negative numbers', async () => {
    const r1 = await apiRequest('POST', '/admin/movies', {
      token: adminToken,
      body: { title: 'Negative Duration', durationMinutes: -90 },
    });
    expect(r1.status).toBe(400);

    const r2 = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: {
        movieId: '00000000-0000-0000-0000-000000000001',
        hallId: '00000000-0000-0000-0000-000000000001',
        startsAt: new Date(Date.now() + 86400_000).toISOString(),
        basePrice: -100,
      },
    });
    expect(r2.status).toBe(400);
  });

  it('returns 400 for invalid dates', async () => {
    const r1 = await apiRequest('GET', '/showtimes', { query: { date: 'not-a-date' } });
    expect(r1.status).toBe(400);

    const r2 = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: {
        movieId: '00000000-0000-0000-0000-000000000001',
        hallId: '00000000-0000-0000-0000-000000000001',
        startsAt: 'invalid-iso-date',
        basePrice: 200,
      },
    });
    expect(r2.status).toBe(400);
  });

  it('returns 400 for missing required fields', async () => {
    const r1 = await apiRequest('POST', '/auth/signup', { body: { email: 'only@example.com' } });
    expect(r1.status).toBe(400);

    const r2 = await apiRequest('POST', '/admin/movies', { token: adminToken, body: {} });
    expect(r2.status).toBe(400);

    const r3 = await apiRequest('POST', '/reservations', { token: userToken, body: {} });
    expect(r3.status).toBe(400);
  });
});
