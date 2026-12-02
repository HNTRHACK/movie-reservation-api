import { config } from '../config';
import { pool, withTransaction } from '../db/pool';
import { mailer, type Email } from './mailer';

export const MAX_ATTEMPTS = 5;
/** Delay before retry n (1-based): 30 s, 60 s, 120 s, 240 s. */
export const backoffSeconds = (attempt: number) => 30 * 2 ** (attempt - 1);

interface Payload {
  name: string;
  reservationId: number;
  movieTitle: string;
  hallName: string;
  startsAt: string;
  seats: string[];
  totalAmount: number;
  refundAmount: number | null;
}

const when = (iso: string) =>
  new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeStyle: 'short', timeZone: config.DEFAULT_TZ }).format(
    new Date(iso),
  );
const money = (n: number) => `${config.CURRENCY} ${n.toFixed(2)}`;

/** Turns an outbox row into the email text. */
export function render(kind: string, p: Payload): Omit<Email, 'to'> {
  const show = `${p.movieTitle}, ${when(p.startsAt)}, ${p.hallName}, seats ${p.seats.join(', ')}`;
  switch (kind) {
    case 'booking_confirmation':
      return {
        subject: `Booking confirmed: ${p.movieTitle}`,
        text: `Hi ${p.name},\n\nYour booking #${p.reservationId} is confirmed.\n${show}\nPaid: ${money(p.totalAmount)}\n\nEnjoy the show!`,
      };
    case 'cancellation':
      return {
        subject: `Booking cancelled: ${p.movieTitle}`,
        text:
          `Hi ${p.name},\n\nYour booking #${p.reservationId} has been cancelled.\n${show}\n` +
          (p.refundAmount ? `A refund of ${money(p.refundAmount)} is on its way.\n` : ''),
      };
    case 'reminder':
      return {
        subject: `Reminder: ${p.movieTitle} starts soon`,
        text: `Hi ${p.name},\n\nYour show starts soon.\n${show}\nBooking #${p.reservationId}.`,
      };
    default:
      throw new Error(`Unknown notification kind ${kind}`);
  }
}

/**
 * Sends due outbox rows, one transaction per row: the row is locked with FOR UPDATE SKIP LOCKED
 * (so several workers or API instances never pick the same row), sent, then marked sent, or
 * rescheduled with backoff, or failed after MAX_ATTEMPTS. Delivery is at-least-once: if the
 * process dies after the mail server accepted the email but before the commit, it is sent again.
 * Returns how many rows were processed.
 */
export async function processOutbox(max = 100) {
  let processed = 0;
  for (; processed < max; processed++) {
    const handled = await withTransaction(async (c) => {
      const { rows } = await c.query(
        `SELECT id, kind, recipient, payload, attempts FROM notifications_outbox
         WHERE status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      );
      const row = rows[0];
      if (!row) return false;
      const attempt = row.attempts + 1;
      try {
        await mailer().send({ to: row.recipient, ...render(row.kind, row.payload) });
        await c.query(
          `UPDATE notifications_outbox SET status = 'sent', attempts = $2, sent_at = now(), last_error = NULL WHERE id = $1`,
          [row.id, attempt],
        );
      } catch (err) {
        await c.query(
          `UPDATE notifications_outbox
           SET attempts = $2::int, last_error = $3,
               status = CASE WHEN $2::int >= $4::int THEN 'failed'::notification_status ELSE 'pending' END,
               next_attempt_at = now() + make_interval(secs => $5)
           WHERE id = $1`,
          [row.id, attempt, String((err as Error).message ?? err).slice(0, 1000), MAX_ATTEMPTS, backoffSeconds(attempt)],
        );
      }
      return true;
    });
    if (!handled) break;
  }
  return processed;
}

/**
 * Queues a reminder for confirmed reservations whose showtime starts within REMINDER_LEAD_MINUTES.
 * Bookings made after the reminder window opened are skipped (they just got their confirmation).
 * UNIQUE (reservation_id, kind) + ON CONFLICT DO NOTHING means running this every minute, or from
 * several instances at once, never queues a reminder twice. Returns how many were queued.
 */
export async function enqueueReminders() {
  const { rows } = await pool.query(
    `WITH due AS (
       SELECT r.id FROM reservations r JOIN showtimes s ON s.id = r.showtime_id
       WHERE r.status = 'confirmed' AND s.status = 'scheduled'
         AND s.starts_at > now() AND s.starts_at <= now() + make_interval(mins => $1)
         AND r.created_at <= s.starts_at - make_interval(mins => $1)
         AND NOT EXISTS (SELECT 1 FROM notifications_outbox o WHERE o.reservation_id = r.id AND o.kind = 'reminder')
     )
     SELECT count(*) AS queued FROM (SELECT enqueue_reservation_email(id, 'reminder') FROM due) q`,
    [config.REMINDER_LEAD_MINUTES],
  );
  return rows[0].queued as number;
}
