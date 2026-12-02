import { describe, expect, it } from 'vitest';
import { apiRequest, extractId, extractList, loginAdmin } from './helpers/client.js';

describe('Movies CRUD & Filtering', () => {
  it('supports admin CRUD, genre filter, search, and pagination', async () => {
    const { token: adminToken } = await loginAdmin();

    // Create two genres
    const g1 = await apiRequest('POST', '/admin/genres', {
      token: adminToken,
      body: { name: `Action-${Date.now()}` },
    });
    expect([200, 201]).toContain(g1.status);
    const genre1Id = extractId(g1.data);

    const g2 = await apiRequest('POST', '/admin/genres', {
      token: adminToken,
      body: { name: `Comedy-${Date.now()}` },
    });
    expect([200, 201]).toContain(g2.status);
    const genre2Id = extractId(g2.data);

    // Create movies
    const suffix = Date.now();
    const m1 = await apiRequest('POST', '/admin/movies', {
      token: adminToken,
      body: {
        title: `Quantum Odyssey ${suffix}`,
        description: 'Space thriller',
        durationMinutes: 130,
        genreIds: genre1Id ? [genre1Id] : undefined,
      },
    });
    expect([200, 201]).toContain(m1.status);
    const m1Id = extractId(m1.data);
    expect(m1Id).toBeTruthy();

    const m2 = await apiRequest('POST', '/admin/movies', {
      token: adminToken,
      body: {
        title: `Laugh Riot ${suffix}`,
        description: 'Pure comedy',
        durationMinutes: 95,
        genreIds: genre2Id ? [genre2Id] : undefined,
      },
    });
    expect([200, 201]).toContain(m2.status);
    const m2Id = extractId(m2.data);

    // Read single movie
    const getOne = await apiRequest('GET', `/movies/${m1Id}`);
    expect(getOne.status).toBe(200);

    // Update movie
    const updateRes = await apiRequest('PATCH', `/admin/movies/${m1Id}`, {
      token: adminToken,
      body: { title: `Quantum Odyssey Updated ${suffix}` },
    });
    expect([200, 204]).toContain(updateRes.status);

    // Search
    const searchRes = await apiRequest('GET', '/movies', { query: { search: `Quantum Odyssey Updated ${suffix}` } });
    expect(searchRes.status).toBe(200);
    const searched = extractList(searchRes.data);
    expect(searched.some((m: any) => m.id === m1Id)).toBe(true);
    expect(searched.some((m: any) => m.id === m2Id)).toBe(false);

    // Genre filter
    if (genre1Id) {
      const genreRes = await apiRequest('GET', '/movies', { query: { genre: String(genre1Id) } });
      expect(genreRes.status).toBe(200);
      const byGenre = extractList(genreRes.data);
      expect(byGenre.some((m: any) => m.id === m1Id)).toBe(true);
      expect(byGenre.some((m: any) => m.id === m2Id)).toBe(false);
    }

    // Pagination
    const page1 = await apiRequest('GET', '/movies', { query: { page: 1, limit: 1 } });
    expect(page1.status).toBe(200);
    expect(extractList(page1.data).length).toBeLessThanOrEqual(1);

    // Delete movie
    const delRes = await apiRequest('DELETE', `/admin/movies/${m2Id}`, { token: adminToken });
    expect([200, 204]).toContain(delRes.status);

    const afterDel = await apiRequest('GET', `/movies/${m2Id}`);
    expect(afterDel.status).toBe(404);
  });
});
