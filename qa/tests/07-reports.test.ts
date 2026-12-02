import { describe, expect, it } from 'vitest';
import { apiRequest, createHall, extractId, extractList, istDate, loginAdmin, signupUser } from './helpers/client.js';

describe('Admin Reports', () => {
  it('calculates revenue excluding cancelled reservations and accurate occupancy %', async () => {
    const { token: adminToken } = await loginAdmin();
    const { token: userToken } = await signupUser();

    const movieRes = await apiRequest('POST', '/admin/movies', {
      token: adminToken,
      body: { title: `Report Movie ${Date.now()}`, durationMinutes: 100 },
    });
    const movieId = extractId(movieRes.data);

    const hallRes = await createHall(adminToken, { totalRows: 2, seatsPerRow: 5 }); // 10 seats total
    const hallId = extractId(hallRes.data);

    const startsAt = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const showtimeRes = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId, startsAt, basePrice: 250 },
    });
    const showtimeId = extractId(showtimeRes.data);
    const day = istDate(startsAt);

    // Revenue for this movie's screening day, before any booking. Scoped by day and read per movie,
    // so bookings made concurrently by other test files can't change it.
    const movieRevenue = async () => {
      const res = await apiRequest('GET', '/admin/reports/revenue', {
        token: adminToken,
        query: { from: day, to: day, groupBy: 'movie' },
      });
      expect(res.status).toBe(200);
      return res.data.data.find((r: any) => r.key === movieId)?.revenue ?? 0;
    };
    const revBefore = await movieRevenue();

    const mapRes = await apiRequest('GET', `/showtimes/${showtimeId}/seats`);
    const seats = extractList(mapRes.data, ['seats', 'seatMap', 'items', 'data']);
    expect(seats.length).toBe(10);

    const seat1Price = Number(seats[0].price);
    const seat2Price = Number(seats[1].price);

    // Book seat 1 (confirmed)
    const b1 = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: [seats[0].id] },
    });
    expect([200, 201]).toContain(b1.status);
    // Bookings start as pending_payment; revenue counts captured payments minus refunds.
    expect((await apiRequest('POST', `/reservations/${extractId(b1.data)}/pay`, { token: userToken, body: {} })).status).toBe(200);

    // Book seat 2 and then cancel it
    const b2 = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: [seats[1].id] },
    });
    expect([200, 201]).toContain(b2.status);
    const b2Id = extractId(b2.data);
    expect((await apiRequest('POST', `/reservations/${b2Id}/pay`, { token: userToken, body: {} })).status).toBe(200);

    const cancelB2 = await apiRequest('DELETE', `/reservations/${b2Id}`, { token: userToken });
    expect([200, 204]).toContain(cancelB2.status);

    const revAfter = await movieRevenue();
    expect(revAfter - revBefore).toBeCloseTo(seat1Price, 2);
    expect(revAfter - revBefore).not.toBeCloseTo(seat1Price + seat2Price, 2);

    // The occupancy report has no showtimeId filter; narrow it to the screening day and find the row.
    const occRes = await apiRequest('GET', '/admin/reports/occupancy', {
      token: adminToken,
      query: { from: day, to: day, limit: 100 },
    });
    expect(occRes.status).toBe(200);
    const showtimeOcc = extractList(occRes.data).find((o: any) => o.showtimeId === showtimeId);
    expect(showtimeOcc?.occupancyPct).toBeCloseTo(10, 1); // 1 out of 10 seats = 10%
  });
});
