import { describe, expect, it } from 'vitest';
import { apiRequest, loginAdmin, loginUser, signupUser } from './helpers/client.js';

describe('Roles & RBAC', () => {
  it('returns 403 for a regular user on every /admin route', async () => {
    const { token } = await signupUser();
    expect(token).toBeTruthy();

    const adminRoutes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'POST', path: '/admin/genres', body: { name: 'Sci-Fi' } },
      { method: 'POST', path: '/admin/movies', body: { title: 'Test', durationMinutes: 120 } },
      { method: 'PUT', path: '/admin/movies/00000000-0000-0000-0000-000000000001', body: { title: 'X' } },
      { method: 'DELETE', path: '/admin/movies/00000000-0000-0000-0000-000000000001' },
      { method: 'POST', path: '/admin/halls', body: { name: 'Hall X', totalRows: 5, seatsPerRow: 10 } },
      { method: 'POST', path: '/admin/showtimes', body: {} },
      { method: 'GET', path: '/admin/reports/revenue' },
      { method: 'GET', path: '/admin/reports/occupancy' },
      { method: 'GET', path: '/admin/reports/top-movies' },
      { method: 'PATCH', path: '/admin/users/00000000-0000-0000-0000-000000000001/role', body: { role: 'admin' } },
    ];

    for (const route of adminRoutes) {
      const res = await apiRequest(route.method, route.path, { token, body: route.body });
      expect(res.status, `${route.method} ${route.path} should return 403`).toBe(403);
    }
  });

  it('allows an admin to promote a user and prevents admin self-demotion', async () => {
    const { token: adminToken, user: adminUser } = await loginAdmin();
    const { email, password, user: regularUser } = await signupUser();
    expect(regularUser?.id).toBeTruthy();

    const promoteRes = await apiRequest('PATCH', `/admin/users/${regularUser.id}/role`, {
      token: adminToken,
      body: { role: 'admin' },
    });
    expect([200, 204]).toContain(promoteRes.status);

    // Verify promoted user can now access admin route
    const { token: promotedToken } = await loginUser(email, password);
    const reportRes = await apiRequest('GET', '/admin/reports/revenue', { token: promotedToken });
    expect(reportRes.status).toBe(200);

    // Admin cannot demote themselves
    const selfId = adminUser?.id;
    expect(selfId).toBeTruthy();
    const selfDemote = await apiRequest('PATCH', `/admin/users/${selfId}/role`, {
      token: adminToken,
      body: { role: 'user' },
    });
    expect([400, 403, 409]).toContain(selfDemote.status);
  });
});
