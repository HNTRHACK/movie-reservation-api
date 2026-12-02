import request from 'supertest';
import net from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { pool } from '../src/db/pool';
import { backoffSeconds, enqueueReminders, MAX_ATTEMPTS, processOutbox } from '../src/notifications';
import { ConsoleMailer, createMailer, setMailer, SmtpMailer, type Email, type Mailer } from '../src/notifications/mailer';
import { hoursFromNow, makeHall, makeMovie, makeShowtime, makeUser } from './helpers';

let server: Server;
beforeAll(() => {
  server = createApp().listen(0);
});
afterEach(() => setMailer(undefined));
afterAll(async () => {
  server.close();
  await pool.end();
});

class FakeMailer implements Mailer {
  sent: Email[] = [];
  constructor(private fail = false) {}
  async send(email: Email) {
    if (this.fail) throw new Error('SMTP 451 try later');
    await new Promise((r) => setTimeout(r, 5));
    this.sent.push(email);
  }
}

async function bookAndPay(hours = 48) {
  const movie = await makeMovie(100);
  const hall = await makeHall(1, 4, 0, 0);
  const showtime = await makeShowtime(movie.id, hall.id, hoursFromNow(hours), 200);
  const user = await makeUser();
  const r = await request(server).post('/reservations').set(user.auth).send({ showtimeId: showtime.id, seatIds: [hall.seats[0].id] });
  await request(server).post(`/reservations/${r.body.reservation.id}/pay`).set(user.auth).send({}).expect(200);
  return { reservationId: r.body.reservation.id as number, user, movie, showtime };
}

const outbox = async (reservationId: number) =>
  (await pool.query(`SELECT * FROM notifications_outbox WHERE reservation_id = $1 ORDER BY id`, [reservationId])).rows;

/** Drains every due row (other test files leave pending rows behind; the fake mailer absorbs them). */
const drain = async () => {
  while ((await processOutbox(500)) > 0);
};

describe('outbox writes', () => {
  it('payment confirmation queues a booking_confirmation in the same transaction', async () => {
    const { reservationId, movie } = await bookAndPay();
    const rows = await outbox(reservationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'booking_confirmation', status: 'pending', attempts: 0 });
    expect(rows[0].payload).toMatchObject({ reservationId, movieTitle: movie.title, seats: ['A1'], totalAmount: 200 });
  });

  it('nothing is queued if the status change rolls back, or for unpaid / failed bookings', async () => {
    const movie = await makeMovie(100);
    const hall = await makeHall(1, 2, 0, 0);
    const showtime = await makeShowtime(movie.id, hall.id, hoursFromNow(48), 200);
    const user = await makeUser();
    const r = (await request(server).post('/reservations').set(user.auth).send({ showtimeId: showtime.id, seatIds: [hall.seats[0].id] }))
      .body.reservation;
    expect(await outbox(r.id)).toHaveLength(0); // pending_payment: no email yet

    const c = await pool.connect();
    await c.query('BEGIN');
    await c.query(`UPDATE reservations SET status = 'confirmed' WHERE id = $1`, [r.id]);
    expect((await c.query(`SELECT count(*) AS n FROM notifications_outbox WHERE reservation_id = $1`, [r.id])).rows[0].n).toBe(1);
    await c.query('ROLLBACK');
    c.release();
    expect(await outbox(r.id)).toHaveLength(0);
  });

  it('cancelling queues a cancellation that mentions the refund', async () => {
    const { reservationId, user } = await bookAndPay();
    await request(server).delete(`/reservations/${reservationId}`).set(user.auth).expect(200);
    const rows = await outbox(reservationId);
    expect(rows.map((r) => r.kind)).toEqual(['booking_confirmation', 'cancellation']);
    expect(rows[1].payload.refundAmount).toBe(200);
  });
});

describe('outbox worker', () => {
  it('sends pending emails once and marks them sent', async () => {
    const fake = new FakeMailer();
    setMailer(fake);
    const { reservationId, movie } = await bookAndPay();
    await drain();
    const [row] = await outbox(reservationId);
    expect(row).toMatchObject({ status: 'sent', attempts: 1, last_error: null });
    expect(row.sent_at).not.toBeNull();
    const mine = fake.sent.filter((e) => e.subject === `Booking confirmed: ${movie.title}`);
    expect(mine).toHaveLength(1);
    expect(mine[0].text).toContain(`#${reservationId}`);
    expect(mine[0].to).toBe(row.recipient);

    await drain();
    expect(fake.sent.filter((e) => e.subject === `Booking confirmed: ${movie.title}`)).toHaveLength(1);
  });

  it('parallel workers never send the same row twice (FOR UPDATE SKIP LOCKED)', async () => {
    const fake = new FakeMailer();
    setMailer(fake);
    const booked = await Promise.all([bookAndPay(), bookAndPay(), bookAndPay(), bookAndPay()]);
    await Promise.all([processOutbox(500), processOutbox(500), processOutbox(500)]);
    for (const b of booked) {
      expect(fake.sent.filter((e) => e.subject === `Booking confirmed: ${b.movie.title}`)).toHaveLength(1);
    }
  });

  it('retries with exponential backoff and gives up as failed after 5 attempts', async () => {
    await drain(); // flush rows from other tests first, with the default mailer
    setMailer(new FakeMailer(true));
    const { reservationId } = await bookAndPay();
    let previousDelay = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await pool.query(`UPDATE notifications_outbox SET next_attempt_at = now() WHERE reservation_id = $1 AND status = 'pending'`, [
        reservationId,
      ]);
      await drain();
      const [row] = await outbox(reservationId);
      expect(row.attempts).toBe(attempt);
      expect(row.last_error).toContain('SMTP 451');
      if (attempt < MAX_ATTEMPTS) {
        expect(row.status).toBe('pending');
        const delay = (row.next_attempt_at.getTime() - Date.now()) / 1000;
        expect(delay).toBeGreaterThan(previousDelay);
        expect(delay).toBeLessThanOrEqual(backoffSeconds(attempt) + 1);
        previousDelay = delay;
      } else {
        expect(row.status).toBe('failed');
      }
    }
    expect(backoffSeconds(1)).toBe(30);
    expect(backoffSeconds(4)).toBe(240);
  });
});

describe('reminders', () => {
  /** Pretends the booking was made long ago, before the reminder window opened. */
  const bookedEarly = (id: number) =>
    pool.query(`UPDATE reservations SET created_at = now() - interval '1 day' WHERE id = $1`, [id]);

  it('queues one reminder for confirmed bookings starting within the lead time, never twice', async () => {
    const soon = await bookAndPay(1.5);
    const later = await bookAndPay(5);
    const lastMinute = await bookAndPay(1); // booked inside the window: no reminder
    await bookedEarly(soon.reservationId);
    await bookedEarly(later.reservationId);

    expect(await enqueueReminders()).toBeGreaterThanOrEqual(1);
    expect(await enqueueReminders()).toBe(0);
    await Promise.all([enqueueReminders(), enqueueReminders()]);

    const kinds = async (id: number) => (await outbox(id)).map((r) => r.kind);
    expect(await kinds(soon.reservationId)).toEqual(['booking_confirmation', 'reminder']);
    expect(await kinds(later.reservationId)).toEqual(['booking_confirmation']);
    expect(await kinds(lastMinute.reservationId)).toEqual(['booking_confirmation']);
    expect(config.REMINDER_LEAD_MINUTES).toBe(120);
  });

  it('skips cancelled bookings', async () => {
    const b = await bookAndPay(1.5);
    await bookedEarly(b.reservationId);
    await request(server).delete(`/reservations/${b.reservationId}`).set(b.user.auth).expect(200);
    await enqueueReminders();
    expect((await outbox(b.reservationId)).map((r) => r.kind)).toEqual(['booking_confirmation', 'cancellation']);
  });
});

describe('mailers', () => {
  it('uses SMTP only when SMTP_HOST is set', () => {
    expect(createMailer({ ...config, SMTP_HOST: undefined })).toBeInstanceOf(ConsoleMailer);
    expect(createMailer({ ...config, SMTP_HOST: 'smtp.example.com' })).toBeInstanceOf(SmtpMailer);
  });

  it('SmtpMailer delivers over SMTP (against a minimal in-process SMTP server)', async () => {
    const received: string[] = [];
    const smtp = net.createServer((sock) => {
      let inData = false;
      let data = '';
      sock.write('220 test ESMTP\r\n');
      sock.on('data', (chunk) => {
        for (const line of chunk.toString().split('\r\n')) {
          if (inData) {
            if (line === '.') {
              inData = false;
              received.push(data);
              sock.write('250 queued\r\n');
            } else data += `${line}\n`;
          } else if (/^(EHLO|HELO)/i.test(line)) sock.write('250 test\r\n');
          else if (/^(MAIL|RCPT)/i.test(line)) sock.write('250 ok\r\n');
          else if (/^DATA/i.test(line)) {
            inData = true;
            sock.write('354 go\r\n');
          } else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n');
        }
      });
    });
    await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));
    const port = (smtp.address() as net.AddressInfo).port;
    const mailer = new SmtpMailer({ ...config, SMTP_HOST: '127.0.0.1', SMTP_PORT: port, SMTP_SECURE: false });
    await mailer.send({ to: 'viewer@test.dev', subject: 'Hello over SMTP', text: 'It works.' });
    smtp.close();
    expect(received).toHaveLength(1);
    expect(received[0]).toContain('Subject: Hello over SMTP');
    expect(received[0]).toContain('To: viewer@test.dev');
  });
});
