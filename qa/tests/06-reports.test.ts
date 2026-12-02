import { describe, it, expect, beforeAll } from 'vitest';
import { apiRequest, createHall, extractId, extractList, istDate, loginAdmin, signupUser } from './helpers/client.js';

// Reports are scoped to this test's own movie and screening date, so bookings made by other
// test files (or the seed) running at the same time can't change the numbers.
describe('Admin Reports (Revenue, Occupancy, Top Movies)', () => {
  let adminToken: string;

  beforeAll(async () => {
    const admin = await loginAdmin();
    adminToken = admin.token;
  });

  it('computes revenue from confirmed reservations only and excludes cancelled ones', async () => {
    const movieRes = await apiRequest('POST', '/admin/movies', {
      token: adminToken,
      body: { title: `QA Report Movie ${Date.now()}`, durationMinutes: 100 },
    });
    const movieId = extractId(movieRes.data)!;

    const hallRes = await createHall(adminToken, { totalRows: 1, seatsPerRow: 4 }); // 4 regular seats
    const hallId = extractId(hallRes.data)!;

    const startsAt = new Date(Date.now() + 15 * 86400_000).toISOString();
    const stRes = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId, startsAt, basePrice: 250 },
    });
    expect(stRes.status).toBe(201);
    const showtimeId = extractId(stRes.data)!;
    const day = istDate(startsAt);

    const mapRes = await apiRequest('GET', `/showtimes/${showtimeId}/seats`);
    const seats = extractList(mapRes.data);

    const { token: userToken } = await signupUser();

    // Book 1 confirmed seat (250) and 1 seat to be cancelled (250)
    const confirmedBook = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: [seats[0].id] },
    });
    expect([200, 201]).toContain(confirmedBook.status);
    // Bookings start as pending_payment; revenue counts captured payments only, so pay for it.
    const paid = await apiRequest('POST', `/reservations/${extractId(confirmedBook.data)}/pay`, { token: userToken, body: {} });
    expect(paid.status).toBe(200);

    const cancelBook = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: [seats[1].id] },
    });
    expect([200, 201]).toContain(cancelBook.status);
    const cancelId = extractId(cancelBook.data)!;
    // Paid and then cancelled: refunded, so it must not count towards net revenue.
    expect((await apiRequest('POST', `/reservations/${cancelId}/pay`, { token: userToken, body: {} })).status).toBe(200);

    const delRes = await apiRequest('DELETE', `/reservations/${cancelId}`, { token: userToken });
    expect([200, 204]).toContain(delRes.status);

    const revRes = await apiRequest('GET', '/admin/reports/revenue', {
      token: adminToken,
      query: { from: day, to: day, groupBy: 'movie' },
    });
    expect(revRes.status).toBe(200);
    const row = revRes.data.data.find((r: any) => r.key === movieId);
    expect(row).toMatchObject({ tickets: 1, revenue: 250 });

    // Occupancy for this showtime: 1 of 4 seats = 25%
    const occRes = await apiRequest('GET', '/admin/reports/occupancy', {
      token: adminToken,
      query: { from: day, to: day, limit: 100 },
    });
    expect(occRes.status).toBe(200);
    const stOcc = extractList(occRes.data).find((item: any) => item.showtimeId === showtimeId);
    expect(stOcc).toMatchObject({ capacity: 4, seatsSold: 1, occupancyPct: 25, revenue: 250 });

    // Top movies for that day includes this movie with its revenue
    const topRes = await apiRequest('GET', '/admin/reports/top-movies', {
      token: adminToken,
      query: { from: day, to: day, limit: 100 },
    });
    expect(topRes.status).toBe(200);
    expect(topRes.data.data.find((m: any) => m.movieId === movieId)).toMatchObject({ tickets: 1, revenue: 250 });
  });
});
