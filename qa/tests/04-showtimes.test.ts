import { describe, expect, it } from 'vitest';
import { apiRequest, extractId, flattenShowtimes, loginAdmin } from './helpers/client.js';

function futureDateStr(daysAhead: number): string {
  const d = new Date(Date.now() + daysAhead * 86_400_000);
  return d.toISOString().slice(0, 10);
}

describe('Showtimes', () => {
  it('rejects overlapping showtimes in the same hall (409), allows same time in different hall, and filters by date', async () => {
    const { token: adminToken } = await loginAdmin();

    const movieRes = await apiRequest('POST', '/admin/movies', {
      token: adminToken,
      body: { title: `Showtime Movie ${Date.now()}`, durationMinutes: 120 },
    });
    expect([200, 201]).toContain(movieRes.status);
    const movieId = extractId(movieRes.data);

    const hall1Res = await apiRequest('POST', '/admin/halls', {
      token: adminToken,
      body: { name: `Hall A-${Date.now()}`, totalRows: 5, seatsPerRow: 6 },
    });
    expect([200, 201]).toContain(hall1Res.status);
    const hall1Id = extractId(hall1Res.data);

    const hall2Res = await apiRequest('POST', '/admin/halls', {
      token: adminToken,
      body: { name: `Hall B-${Date.now()}`, totalRows: 5, seatsPerRow: 6 },
    });
    expect([200, 201]).toContain(hall2Res.status);
    const hall2Id = extractId(hall2Res.data);

    const date1 = futureDateStr(5);
    const date2 = futureDateStr(6);
    const start1 = `${date1}T14:00:00.000Z`;
    const overlapStart = `${date1}T15:00:00.000Z`; // overlaps 14:00-16:00

    const s1 = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId: hall1Id, startsAt: start1, basePrice: 200 },
    });
    expect([200, 201]).toContain(s1.status);
    const s1Id = extractId(s1.data);

    // Overlapping in same hall -> 409
    const sOverlap = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId: hall1Id, startsAt: overlapStart, basePrice: 200 },
    });
    expect(sOverlap.status).toBe(409);

    // Same time in different hall -> allowed
    const sDiffHall = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId: hall2Id, startsAt: start1, basePrice: 200 },
    });
    expect([200, 201]).toContain(sDiffHall.status);
    const sDiffHallId = extractId(sDiffHall.data);

    // Different date showtime
    const sDate2 = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId: hall1Id, startsAt: `${date2}T14:00:00.000Z`, basePrice: 200 },
    });
    expect([200, 201]).toContain(sDate2.status);
    const sDate2Id = extractId(sDate2.data);

    // GET by date returns only that date's showtimes
    const byDate1 = await apiRequest('GET', '/showtimes', { query: { date: date1 } });
    expect(byDate1.status).toBe(200);
    // The listing is grouped by movie (spec: "movies with their showtimes for that date").
    const list1 = flattenShowtimes(byDate1.data);
    expect(list1.some((s: any) => s.id === s1Id)).toBe(true);
    expect(list1.some((s: any) => s.id === sDiffHallId)).toBe(true);
    expect(list1.some((s: any) => s.id === sDate2Id)).toBe(false);
  });
});
