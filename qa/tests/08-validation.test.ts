import { describe, expect, it } from 'vitest';
import { apiRequest, loginAdmin, signupUser } from './helpers/client.js';

describe('Input Validation (400, never 500)', () => {
  it('returns 400 for malformed UUIDs/IDs, negative numbers, invalid dates, and missing fields', async () => {
    const { token: adminToken } = await loginAdmin();
    const { token: userToken } = await signupUser();

    const cases: Array<{ name: string; method: string; path: string; token?: string; body?: unknown; query?: Record<string, string> }> = [
      { name: 'bad movie id', method: 'GET', path: '/movies/not-a-valid-uuid' },
      { name: 'bad showtime id', method: 'GET', path: '/showtimes/not-a-valid-uuid/seats' },
      { name: 'bad reservation id', method: 'DELETE', path: '/reservations/not-a-valid-uuid', token: userToken },
      { name: 'negative duration', method: 'POST', path: '/admin/movies', token: adminToken, body: { title: 'Bad', durationMinutes: -10 } },
      { name: 'negative price', method: 'POST', path: '/admin/showtimes', token: adminToken, body: { movieId: '00000000-0000-0000-0000-000000000001', hallId: '00000000-0000-0000-0000-000000000001', startsAt: new Date(Date.now() + 86400000).toISOString(), basePrice: -50 } },
      { name: 'negative pagination', method: 'GET', path: '/movies', query: { page: '-1', limit: '-5' } },
      { name: 'invalid date query', method: 'GET', path: '/showtimes', query: { date: '2026-99-99' } },
      { name: 'missing signup fields', method: 'POST', path: '/auth/signup', body: { email: 'incomplete@example.com' } },
      { name: 'missing reservation fields', method: 'POST', path: '/reservations', token: userToken, body: {} },
    ];

    for (const c of cases) {
      const res = await apiRequest(c.method, c.path, { token: c.token, body: c.body, query: c.query });
      expect(res.status, `${c.name} returned ${res.status} instead of 400`).toBe(400);
    }
  });
});
