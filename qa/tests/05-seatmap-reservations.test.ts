import { describe, it, expect, beforeAll } from 'vitest';
import { apiRequest, createHall, extractId, extractList, loginAdmin, signupUser } from './helpers/client.js';

describe('Seat Map & Reservations', () => {
  let adminToken: string;
  let movieId: string | number;
  let hallId: string | number;
  let otherHallId: string | number;
  let showtimeId: string | number;
  let hallSeats: Array<{ id: string | number; seatType?: string; price?: number }> = [];
  let otherHallSeatId: string | number;

  beforeAll(async () => {
    const admin = await loginAdmin();
    adminToken = admin.token;

    const movieRes = await apiRequest('POST', '/admin/movies', {
      token: adminToken,
      body: { title: `QA Booking Movie ${Date.now()}`, durationMinutes: 120 },
    });
    expect([200, 201]).toContain(movieRes.status);
    movieId = extractId(movieRes.data)!;

    // Halls generate their own seats: 2 rows x 6 = 6 regular (row A) + 6 premium (row B).
    const hallRes = await createHall(adminToken, { totalRows: 2, seatsPerRow: 6, premiumRows: 1 });
    expect([200, 201]).toContain(hallRes.status);
    hallId = extractId(hallRes.data)!;

    const otherHallRes = await createHall(adminToken, { totalRows: 1, seatsPerRow: 1 });
    expect([200, 201]).toContain(otherHallRes.status);
    otherHallId = extractId(otherHallRes.data)!;
    otherHallSeatId = otherHallRes.data.hall.seats[0].id;

    const futureStart = new Date(Date.now() + 12 * 86400_000).toISOString();
    const stRes = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId, startsAt: futureStart, basePrice: 200 },
    });
    expect([200, 201]).toContain(stRes.status);
    showtimeId = extractId(stRes.data)!;

    // Fetch seat map to get seat IDs and prices
    const mapRes = await apiRequest('GET', `/showtimes/${showtimeId}/seats`);
    expect(mapRes.status).toBe(200);
    hallSeats = extractList(mapRes.data);
    expect(hallSeats.length).toBeGreaterThanOrEqual(12);

  });

  it('shows correct available/taken flags and prices per seat type on seat map', async () => {
    const mapRes = await apiRequest('GET', `/showtimes/${showtimeId}/seats`);
    expect(mapRes.status).toBe(200);
    const seats = extractList(mapRes.data);
    expect(seats.length).toBeGreaterThanOrEqual(12);

    for (const s of seats) {
      const avail = s.available ?? s.isAvailable ?? (s.status === 'available');
      expect(avail).toBe(true);
      // base 200 x multiplier: regular 1.0, premium 1.5, recliner 2.0
      expect(s.price).toBe({ regular: 200, premium: 300, recliner: 400 }[s.type as string]);
    }
    expect(seats.filter((s: any) => s.type === 'premium')).toHaveLength(6);
  });

  it('books seats, returns correct total, marks seats taken, and rejects double-booking with 409', async () => {
    const { token: userToken } = await signupUser();
    const targetSeats = hallSeats.slice(0, 2);
    const expectedTotal = targetSeats.reduce((sum, s) => sum + Number(s.price ?? 200), 0);

    const bookRes = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: targetSeats.map((s) => s.id) },
    });
    expect([200, 201]).toContain(bookRes.status);
    const total = Number(bookRes.data?.reservation?.totalAmount);
    expect(total).toBe(expectedTotal);

    // Seat map should now show those seats as taken
    const mapRes = await apiRequest('GET', `/showtimes/${showtimeId}/seats`);
    const updatedSeats = extractList(mapRes.data);
    for (const ts of targetSeats) {
      const found = updatedSeats.find((s: any) => s.id === ts.id);
      const avail = found?.available ?? found?.isAvailable ?? (found?.status === 'available');
      expect(avail).toBe(false);
    }

    // Another user trying to book the same seat gets 409
    const { token: otherToken } = await signupUser();
    const conflictRes = await apiRequest('POST', '/reservations', {
      token: otherToken,
      body: { showtimeId, seatIds: [targetSeats[0].id] },
    });
    expect(conflictRes.status).toBe(409);
  });

  it('rejects duplicate seat ids in a single reservation request', async () => {
    const { token: userToken } = await signupUser();
    const seatId = hallSeats[2].id;
    const res = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: [seatId, seatId] },
    });
    expect([400, 422]).toContain(res.status);
  });

  it('rejects seats belonging to a different hall', async () => {
    const { token: userToken } = await signupUser();
    const res = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: [otherHallSeatId] },
    });
    expect([400, 404, 422]).toContain(res.status);
  });

  it('rejects booking more than 10 seats in one request', async () => {
    const { token: userToken } = await signupUser();
    const elevenSeats = hallSeats.slice(0, 11).map((s) => s.id);
    const res = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: elevenSeats },
    });
    expect([400, 422]).toContain(res.status);
  });

  // A started showtime can't be created through the API, so black-box we can only check that the
  // API refuses past start times. Booking a started showtime is covered in the main suite
  // (tests/reservations.test.ts backdates a showtime directly in the database).
  it('refuses to create a showtime that starts in the past', async () => {
    const res = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId: otherHallId, startsAt: new Date(Date.now() - 2 * 3600_000).toISOString(), basePrice: 200 },
    });
    expect(res.status).toBe(400);
  });

  it('allows cancelling own upcoming reservation and frees the seats', async () => {
    const { token: userToken } = await signupUser();
    const seat = hallSeats[3];

    const bookRes = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: [seat.id] },
    });
    expect([200, 201]).toContain(bookRes.status);
    const reservationId = extractId(bookRes.data)!;

    const cancelRes = await apiRequest('DELETE', `/reservations/${reservationId}`, { token: userToken });
    expect([200, 204]).toContain(cancelRes.status);

    // Seat should be available again
    const mapRes = await apiRequest('GET', `/showtimes/${showtimeId}/seats`);
    const found = extractList(mapRes.data).find((s: any) => s.id === seat.id);
    const avail = found?.available ?? found?.isAvailable ?? (found?.status === 'available');
    expect(avail).toBe(true);
  });

  it('rejects cancelling someone else’s reservation with 403 or 404', async () => {
    const { token: ownerToken } = await signupUser();
    const { token: attackerToken } = await signupUser();
    const seat = hallSeats[4];

    const bookRes = await apiRequest('POST', '/reservations', {
      token: ownerToken,
      body: { showtimeId, seatIds: [seat.id] },
    });
    expect([200, 201]).toContain(bookRes.status);
    const reservationId = extractId(bookRes.data)!;

    const cancelRes = await apiRequest('DELETE', `/reservations/${reservationId}`, { token: attackerToken });
    expect([403, 404]).toContain(cancelRes.status);
  });
});
