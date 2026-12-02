import request from 'supertest';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { expireUnpaidReservations, PENDING_PAYMENT_TIMEOUT_SECONDS } from '../src/jobs';
import { MockProvider, setPaymentProvider } from '../src/payments';
import type { ChargeRequest } from '../src/payments/provider';
import { hoursFromNow, makeHall, makeMovie, makeShowtime, makeUser } from './helpers';

let server: Server;
beforeAll(() => {
  server = createApp().listen(0);
});
afterEach(() => setPaymentProvider(undefined));
afterAll(async () => {
  server.close();
  await pool.end();
});

type Auth = Record<string, string>;

async function setup(basePrice = 200) {
  const movie = await makeMovie(100);
  const hall = await makeHall(2, 5, 0, 0);
  const showtime = await makeShowtime(movie.id, hall.id, hoursFromNow(72), basePrice);
  return { showtime, seats: hall.seats };
}
const book = (auth: Auth, showtimeId: number, seatIds: number[], key?: string) => {
  const r = request(server).post('/reservations').set(auth);
  if (key) r.set('Idempotency-Key', key);
  return r.send({ showtimeId, seatIds });
};
const pay = (auth: Auth, reservationId: number, key?: string) => {
  const r = request(server).post(`/reservations/${reservationId}/pay`).set(auth);
  if (key) r.set('Idempotency-Key', key);
  return r.send({});
};
const seatStatus = async (showtimeId: number, seatId: number) =>
  (await request(server).get(`/showtimes/${showtimeId}/seats`)).body.seats.find((s: { id: number }) => s.id === seatId)
    .status as string;

/** A provider that counts charges, to prove retries never charge twice. */
class CountingProvider extends MockProvider {
  charges: ChargeRequest[] = [];
  async charge(req: ChargeRequest) {
    this.charges.push(req);
    await new Promise((r) => setTimeout(r, 50)); // widen race windows
    return super.charge(req);
  }
}

describe('payment flow', () => {
  it('a new reservation is pending_payment with a deadline, and its seats are blocked', async () => {
    const { showtime, seats } = await setup();
    const [a, b] = await Promise.all([makeUser(), makeUser()]);
    const res = await book(a.auth, showtime.id, [seats[0].id]);
    expect(res.status).toBe(201);
    expect(res.body.reservation).toMatchObject({ status: 'pending_payment', payment: null });
    expect(new Date(res.body.reservation.paymentDueAt).getTime()).toBeGreaterThan(Date.now());
    expect(await seatStatus(showtime.id, seats[0].id)).toBe('taken');
    expect((await book(b.auth, showtime.id, [seats[0].id])).body.error.code).toBe('SEATS_TAKEN');
  });

  it('paying captures the payment and confirms the reservation; paying again is 409', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const r = (await book(user.auth, showtime.id, [seats[0].id, seats[1].id])).body.reservation;
    const res = await pay(user.auth, r.id);
    expect(res.status).toBe(200);
    expect(res.body.reservation).toMatchObject({
      status: 'confirmed',
      payment: { status: 'captured', amount: 400, currency: 'INR', provider: 'mock' },
    });
    expect(res.body.reservation.payment.providerRef).toMatch(/^mock_ch_/);
    expect(res.body.reservation.seats.every((s: { status: string }) => s.status === 'confirmed')).toBe(true);
    expect((await pay(user.auth, r.id)).body.error.code).toBe('ALREADY_PAID');
  });

  it('a declined payment (amount ending in .13) fails the reservation with 402 and frees the seats', async () => {
    const { showtime, seats } = await setup(100.13);
    const user = await makeUser();
    const r = (await book(user.auth, showtime.id, [seats[0].id])).body.reservation;
    const res = await pay(user.auth, r.id);
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('PAYMENT_FAILED');
    expect(res.body.error.details.reservation).toMatchObject({ status: 'failed', payment: { status: 'failed' } });
    expect(await seatStatus(showtime.id, seats[0].id)).toBe('available');
    expect((await pay(user.auth, r.id)).body.error.code).toBe('RESERVATION_NOT_PAYABLE');
  });

  it("refuses to pay someone else's reservation (403) or an unknown one (404)", async () => {
    const { showtime, seats } = await setup();
    const [owner, other] = await Promise.all([makeUser(), makeUser()]);
    const r = (await book(owner.auth, showtime.id, [seats[0].id])).body.reservation;
    expect((await pay(other.auth, r.id)).status).toBe(403);
    expect((await pay(owner.auth, 999999)).status).toBe(404);
    expect((await request(server).get(`/reservations/${r.id}`).set(other.auth)).status).toBe(403);
    expect((await request(server).get(`/reservations/${r.id}`).set(owner.auth)).body.reservation.id).toBe(r.id);
  });
});

describe('payment deadline', () => {
  const overdue = (id: number) =>
    pool.query(`UPDATE reservations SET payment_due_at = now() - interval '1 second' WHERE id = $1`, [id]);

  it('unpaid seats free up at the deadline: others can book them; the old reservation becomes expired', async () => {
    const { showtime, seats } = await setup();
    const [a, b] = await Promise.all([makeUser(), makeUser()]);
    const r = (await book(a.auth, showtime.id, [seats[0].id])).body.reservation;
    await overdue(r.id);
    expect(await seatStatus(showtime.id, seats[0].id)).toBe('available');
    expect((await book(b.auth, showtime.id, [seats[0].id])).status).toBe(201);
    const { rows } = await pool.query(`SELECT status FROM reservations WHERE id = $1`, [r.id]);
    expect(rows[0].status).toBe('expired');
    expect((await pay(a.auth, r.id)).body.error.code).toBe('RESERVATION_NOT_PAYABLE');
  });

  it('paying after the deadline is 409 RESERVATION_EXPIRED and expires it; the sweeper expires the rest', async () => {
    const { showtime, seats } = await setup();
    const other = await setup(); // separate showtime: expiring r1 also expires stale rows of its own showtime
    const user = await makeUser();
    const r1 = (await book(user.auth, showtime.id, [seats[0].id])).body.reservation;
    const r2 = (await book(user.auth, other.showtime.id, [other.seats[0].id])).body.reservation;
    await overdue(r1.id);
    await overdue(r2.id);
    const late = await pay(user.auth, r1.id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('RESERVATION_EXPIRED');
    expect((await request(server).get(`/reservations/${r1.id}`).set(user.auth)).body.reservation.status).toBe('expired');

    expect(await expireUnpaidReservations()).toBeGreaterThanOrEqual(1);
    expect((await request(server).get(`/reservations/${r2.id}`).set(user.auth)).body.reservation.status).toBe('expired');
  });

  it('a payment stuck at the provider keeps the seats; the sweeper fails it after the timeout', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    setPaymentProvider({
      name: 'mock',
      charge: () => Promise.reject(new Error('gateway timeout')),
      refund: () => Promise.reject(new Error('unused')),
    });
    const r = (await book(user.auth, showtime.id, [seats[0].id])).body.reservation;
    const res = await pay(user.auth, r.id);
    expect(res.status).toBe(502);
    await overdue(r.id);
    // Outcome unknown: the seat stays blocked and the user can't cancel under it.
    expect(await seatStatus(showtime.id, seats[0].id)).toBe('taken');
    expect((await request(server).delete(`/reservations/${r.id}`).set(user.auth)).body.error.code).toBe('PAYMENT_IN_PROGRESS');

    await pool.query(
      `UPDATE payments SET created_at = now() - make_interval(secs => $2 + 1) WHERE reservation_id = $1`,
      [r.id, PENDING_PAYMENT_TIMEOUT_SECONDS],
    );
    await expireUnpaidReservations();
    const after = (await request(server).get(`/reservations/${r.id}`).set(user.auth)).body.reservation;
    expect(after).toMatchObject({ status: 'expired', payment: { status: 'failed' } });
    expect(await seatStatus(showtime.id, seats[0].id)).toBe('available');
  });
});

describe('cancelling and refunds', () => {
  it('cancelling a paid reservation records a succeeded refund; cancelling an unpaid one does not', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const paid = (await book(user.auth, showtime.id, [seats[0].id])).body.reservation;
    await pay(user.auth, paid.id).expect(200);
    const cancelled = await request(server).delete(`/reservations/${paid.id}`).set(user.auth);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.reservation).toMatchObject({
      status: 'cancelled',
      payment: { status: 'captured', amount: 200 },
      refund: { status: 'succeeded', amount: 200 },
    });
    expect(cancelled.body.reservation.refund.providerRef).toMatch(/^mock_rf_/);

    const unpaid = (await book(user.auth, showtime.id, [seats[1].id])).body.reservation;
    const res = await request(server).delete(`/reservations/${unpaid.id}`).set(user.auth);
    expect(res.body.reservation).toMatchObject({ status: 'cancelled', refund: null });
  });
});

describe('Idempotency-Key', () => {
  it('replays POST /reservations for the same key instead of booking twice', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const first = await book(user.auth, showtime.id, [seats[0].id], 'book-1');
    const again = await book(user.auth, showtime.id, [seats[0].id], 'book-1');
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    const { rows } = await pool.query(`SELECT count(*) AS n FROM reservations WHERE user_id = $1`, [user.id]);
    expect(rows[0].n).toBe(1);

    // Same key, different request -> 400; keys are per user, so another user may reuse the string.
    expect((await book(user.auth, showtime.id, [seats[1].id], 'book-1')).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const other = await makeUser();
    expect((await book(other.auth, showtime.id, [seats[1].id], 'book-1')).status).toBe(201);
  });

  it('5 parallel requests with one key create exactly one reservation', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const results = await Promise.all(Array.from({ length: 5 }, () => book(user.auth, showtime.id, [seats[2].id], 'race-key')));
    expect(results.every((r) => [201, 409].includes(r.status))).toBe(true);
    const ids = new Set(results.filter((r) => r.status === 201).map((r) => r.body.reservation.id));
    expect(ids.size).toBe(1);
    const { rows } = await pool.query(`SELECT count(*) AS n FROM reservations WHERE user_id = $1`, [user.id]);
    expect(rows[0].n).toBe(1);
  });

  it('the same key never charges twice, and retries with new keys or in parallel charge at most once', async () => {
    const provider = new CountingProvider();
    setPaymentProvider(provider);
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const r = (await book(user.auth, showtime.id, [seats[0].id])).body.reservation;

    const first = await pay(user.auth, r.id, 'pay-1');
    const replay = await pay(user.auth, r.id, 'pay-1');
    expect(first.status).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect((await pay(user.auth, r.id, 'pay-2')).body.error.code).toBe('ALREADY_PAID');
    expect(provider.charges).toHaveLength(1);

    const r2 = (await book(user.auth, showtime.id, [seats[1].id])).body.reservation;
    const parallel = await Promise.all(Array.from({ length: 5 }, (_, i) => pay(user.auth, r2.id, `parallel-${i}`)));
    expect(parallel.filter((x) => x.status === 200)).toHaveLength(1);
    expect(parallel.filter((x) => x.status === 409)).toHaveLength(4);
    expect(provider.charges).toHaveLength(2);
    const { rows } = await pool.query(`SELECT count(*) AS n FROM payments WHERE reservation_id = $1`, [r2.id]);
    expect(rows[0].n).toBe(1);
  });

  it('rejects malformed keys', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    expect((await book(user.auth, showtime.id, [seats[0].id], 'x'.repeat(256))).body.error.code).toBe('BAD_IDEMPOTENCY_KEY');
  });
});

describe('database-level payment rules', () => {
  it('payments only for pending reservations; at most one captured payment per reservation', async () => {
    const { showtime, seats } = await setup();
    const user = await makeUser();
    const r = (await book(user.auth, showtime.id, [seats[0].id])).body.reservation;
    await pool.query(`INSERT INTO payments (reservation_id, amount, provider, status) VALUES ($1, 200, 'mock', 'captured')`, [r.id]);
    await expect(
      pool.query(`INSERT INTO payments (reservation_id, amount, provider, status) VALUES ($1, 200, 'mock', 'captured')`, [r.id]),
    ).rejects.toMatchObject({ code: '23505' });
    await pool.query(`UPDATE reservations SET status = 'confirmed' WHERE id = $1`, [r.id]);
    await expect(
      pool.query(`INSERT INTO payments (reservation_id, amount, provider) VALUES ($1, 200, 'mock')`, [r.id]),
    ).rejects.toMatchObject({ code: 'MR409' });
    // And reservations only move along allowed paths.
    await expect(pool.query(`UPDATE reservations SET status = 'pending_payment' WHERE id = $1`, [r.id])).rejects.toMatchObject({
      code: 'MR409',
    });
  });
});
