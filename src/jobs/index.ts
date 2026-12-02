import { config } from '../config';
import { pool } from '../db/pool';
import { logger } from '../logger';
import { enqueueReminders, processOutbox } from '../notifications';

/**
 * Deletes expired seat holds. Expired holds already stop counting on their own (every query and
 * the EXCLUDE constraint compare against expires_at), so this only keeps the table small.
 */
export async function cleanupExpiredHolds() {
  const { rowCount } = await pool.query(`DELETE FROM seat_holds WHERE expires_at <= now()`);
  return rowCount ?? 0;
}

/** A payment still `pending` this long after it started is treated as failed (gateway never answered). */
export const PENDING_PAYMENT_TIMEOUT_SECONDS = 300;

/**
 * Expires unpaid reservations past their deadline. Their seats already stopped counting at the
 * deadline (blocked_seats checks payment_due_at, and the booking trigger expires stale rows of a
 * showtime before inserting), so this mainly makes `status` truthful for users and reports.
 * Payments stuck in `pending` past the timeout are failed first so their reservations can expire.
 */
export async function expireUnpaidReservations() {
  // shortcut: a stuck payment is marked failed without asking the gateway; add reconciliation for a real provider.
  await pool.query(
    `UPDATE payments SET status = 'failed', failure_reason = 'Timed out waiting for the provider', updated_at = now()
     WHERE status = 'pending' AND created_at <= now() - make_interval(secs => $1)`,
    [PENDING_PAYMENT_TIMEOUT_SECONDS],
  );
  const { rows } = await pool.query(`SELECT expire_stale_reservations(NULL) AS n`);
  return rows[0].n as number;
}

export async function cleanupIdempotencyKeys() {
  const { rowCount } = await pool.query(
    `DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1)`,
    [config.IDEMPOTENCY_TTL_HOURS],
  );
  return rowCount ?? 0;
}

/** Expired refresh tokens can no longer be used or reused, so they can go. */
export async function cleanupExpiredRefreshTokens() {
  const { rowCount } = await pool.query(`DELETE FROM refresh_tokens WHERE expires_at <= now()`);
  return rowCount ?? 0;
}

type Job = { name: string; everyMs: number; run: () => Promise<unknown> };

const every = config.CLEANUP_INTERVAL_SECONDS * 1000;
const JOBS: Job[] = [
  { name: 'cleanup-expired-holds', everyMs: every, run: cleanupExpiredHolds },
  { name: 'expire-unpaid-reservations', everyMs: every, run: expireUnpaidReservations },
  { name: 'cleanup-idempotency-keys', everyMs: every * 10, run: cleanupIdempotencyKeys },
  { name: 'cleanup-refresh-tokens', everyMs: every * 10, run: cleanupExpiredRefreshTokens },
  { name: 'send-notifications', everyMs: config.OUTBOX_POLL_SECONDS * 1000, run: () => processOutbox() },
  { name: 'enqueue-reminders', everyMs: 60_000, run: enqueueReminders },
];

/** Starts the in-process scheduler. A job never overlaps itself; failures are logged and retried next tick. */
export function startJobs() {
  const timers = JOBS.map((job) => {
    let running = false;
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        const result = await job.run();
        logger.debug({ job: job.name, result }, 'job ran');
      } catch (err) {
        logger.error({ err, job: job.name }, 'job failed');
      } finally {
        running = false;
      }
    }, job.everyMs);
    timer.unref();
    return timer;
  });
  return () => timers.forEach(clearInterval);
}
