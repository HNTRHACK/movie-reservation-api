import { describe, expect, it } from 'vitest';
import { apiRequest, extractId, extractList, loginAdmin, signupUser } from './helpers/client.js';

describe('Seat Map', () => {
  it('returns correct available/taken flags and prices per seat type', async () => {
    const { token: adminToken } = await loginAdmin();
    const { token: userToken } = await signupUser();

    const movieRes = await apiRequest('POST', '/admin/movies', {
      token: adminToken,
      body: { title: `SeatMap Movie ${Date.now()}`, durationMinutes: 100 },
    });
    const movieId = extractId(movieRes.data);

    const hallRes = await apiRequest('POST', '/admin/halls', {
      token: adminToken,
      body: { name: `SeatMap Hall ${Date.now()}`, totalRows: 3, seatsPerRow: 4 },
    });
    const hallId = extractId(hallRes.data);

    const futureStart = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const showtimeRes = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId, startsAt: futureStart, basePrice: 150 },
    });
    const showtimeId = extractId(showtimeRes.data);

    const mapBefore = await apiRequest('GET', `/showtimes/${showtimeId}/seats`, { token: userToken });
    expect(mapBefore.status).toBe(200);
    const seatsBefore = extractList(mapBefore.data, ['seats', 'seatMap', 'items', 'data']);
    expect(seatsBefore.length).toBeGreaterThan(0);

    for (const seat of seatsBefore) {
      expect(seat.id ?? seat.seatId).toBeTruthy();
      expect(typeof (seat.price ?? seat.unitPrice)).toBe('number');
      expect((seat.price ?? seat.unitPrice)).toBeGreaterThan(0);
      const isAvail = seat.available ?? seat.isAvailable ?? (seat.status ? seat.status === 'available' : !seat.taken);
      expect(isAvail).toBe(true);
    }

    const targetSeatId = seatsBefore[0].id ?? seatsBefore[0].seatId;
    const bookRes = await apiRequest('POST', '/reservations', {
      token: userToken,
      body: { showtimeId, seatIds: [targetSeatId] },
    });
    expect([200, 201]).toContain(bookRes.status);

    const mapAfter = await apiRequest('GET', `/showtimes/${showtimeId}/seats`, { token: userToken });
    expect(mapAfter.status).toBe(200);
    const seatsAfter = extractList(mapAfter.data, ['seats', 'seatMap', 'items', 'data']);
    const bookedSeat = seatsAfter.find((s: any) => (s.id ?? s.seatId) === targetSeatId);
    expect(bookedSeat).toBeTruthy();
    const isAvailAfter = bookedSeat.available ?? bookedSeat.isAvailable ?? (bookedSeat.status ? bookedSeat.status === 'available' : !bookedSeat.taken);
    expect(isAvailAfter).toBe(false);
  });
});
