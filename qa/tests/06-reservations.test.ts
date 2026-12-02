import { describe, expect, it } from 'vitest';
import { apiRequest, extractId, extractList, loginAdmin, signupUser } from './helpers/client.js';

describe('Reservations', () => {
  it('enforces all booking and cancellation business rules', async () => {
    const { token: adminToken } = await loginAdmin();
    const { token: user1Token } = await signupUser();
    const { token: user2Token } = await signupUser();

    const movieRes = await apiRequest('POST', '/admin/movies', {
      token: adminToken,
      body: { title: `Res Movie ${Date.now()}`, durationMinutes: 110 },
    });
    const movieId = extractId(movieRes.data);

    const hall1Res = await apiRequest('POST', '/admin/halls', {
      token: adminToken,
      body: { name: `Res Hall 1-${Date.now()}`, totalRows: 4, seatsPerRow: 5 },
    });
    const hall1Id = extractId(hall1Res.data);

    const hall2Res = await apiRequest('POST', '/admin/halls', {
      token: adminToken,
      body: { name: `Res Hall 2-${Date.now()}`, totalRows: 2, seatsPerRow: 5 },
    });
    const hall2Id = extractId(hall2Res.data);

    const futureStart = new Date(Date.now() + 8 * 86_400_000).toISOString();
    const s1Res = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId: hall1Id, startsAt: futureStart, basePrice: 200 },
    });
    const showtime1Id = extractId(s1Res.data);

    const s2Res = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId: hall2Id, startsAt: futureStart, basePrice: 200 },
    });
    const showtime2Id = extractId(s2Res.data);

    const map1 = await apiRequest('GET', `/showtimes/${showtime1Id}/seats`);
    const seats1 = extractList(map1.data, ['seats', 'seatMap', 'items', 'data']);
    expect(seats1.length).toBeGreaterThanOrEqual(12);

    const map2 = await apiRequest('GET', `/showtimes/${showtime2Id}/seats`);
    const seats2 = extractList(map2.data, ['seats', 'seatMap', 'items', 'data']);
    expect(seats2.length).toBeGreaterThanOrEqual(1);

    const s1A = seats1[0];
    const s1B = seats1[1];
    const expectedTotal = Number(s1A.price ?? s1A.unitPrice) + Number(s1B.price ?? s1B.unitPrice);

    // 1. Successful booking returns correct total
    const bookOk = await apiRequest('POST', '/reservations', {
      token: user1Token,
      body: { showtimeId: showtime1Id, seatIds: [s1A.id ?? s1A.seatId, s1B.id ?? s1B.seatId] },
    });
    expect([200, 201]).toContain(bookOk.status);
    const res1Id = extractId(bookOk.data);
    const actualTotal = Number(bookOk.data?.reservation?.totalAmount);
    expect(actualTotal).toBe(expectedTotal);

    // 2. Seat already taken -> 409
    const bookTaken = await apiRequest('POST', '/reservations', {
      token: user2Token,
      body: { showtimeId: showtime1Id, seatIds: [s1A.id ?? s1A.seatId] },
    });
    expect(bookTaken.status).toBe(409);

    // 3. Duplicate seat IDs in one request -> rejected
    const dupSeatId = seats1[2].id ?? seats1[2].seatId;
    const bookDup = await apiRequest('POST', '/reservations', {
      token: user2Token,
      body: { showtimeId: showtime1Id, seatIds: [dupSeatId, dupSeatId] },
    });
    expect([400, 409, 422]).toContain(bookDup.status);

    // 4. Seats from a different hall -> rejected
    const otherHallSeatId = seats2[0].id ?? seats2[0].seatId;
    const bookWrongHall = await apiRequest('POST', '/reservations', {
      token: user2Token,
      body: { showtimeId: showtime1Id, seatIds: [otherHallSeatId] },
    });
    expect([400, 404, 409, 422]).toContain(bookWrongHall.status);

    // 5. More than 10 seats -> rejected
    const elevenSeats = seats1.slice(2, 13).map((s: any) => s.id ?? s.seatId);
    if (elevenSeats.length === 11) {
      const book11 = await apiRequest('POST', '/reservations', {
        token: user2Token,
        body: { showtimeId: showtime1Id, seatIds: elevenSeats },
      });
      expect([400, 422]).toContain(book11.status);
    }

    // 6. Cancelling someone else's reservation -> rejected (403 or 404)
    const cancelOther = await apiRequest('DELETE', `/reservations/${res1Id}`, {
      token: user2Token,
    });
    expect([403, 404]).toContain(cancelOther.status);

    // 7. Cancelling own upcoming reservation frees the seats
    const cancelOwn = await apiRequest('DELETE', `/reservations/${res1Id}`, {
      token: user1Token,
    });
    expect([200, 204]).toContain(cancelOwn.status);

    const rebookFreed = await apiRequest('POST', '/reservations', {
      token: user2Token,
      body: { showtimeId: showtime1Id, seatIds: [s1A.id ?? s1A.seatId] },
    });
    expect([200, 201]).toContain(rebookFreed.status);

    // 8. A started showtime can't be created through the API (400), so it can't be booked black-box.
    //    Booking a started showtime (409) is covered in the main suite, which backdates one in the DB.
    const pastStart = new Date(Date.now() - 3600_000).toISOString();
    const pastShowtime = await apiRequest('POST', '/admin/showtimes', {
      token: adminToken,
      body: { movieId, hallId: hall2Id, startsAt: pastStart, basePrice: 200 },
    });
    expect(pastShowtime.status).toBe(400);
  });
});
