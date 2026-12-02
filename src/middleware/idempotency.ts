import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import { pool } from '../db/pool';
import { AppError } from '../errors';
import { logger } from '../logger';

/** An in_progress key older than this is treated as abandoned (the server died mid-request). */
const ABANDONED_AFTER_SECONDS = 60;

/**
 * Idempotency-Key support (after requireAuth). The first request with a given key runs and its
 * response (status + JSON body) is stored before it is sent; later requests with the same key
 * get that stored response replayed, with `Idempotent-Replayed: true`. Keys are scoped per user.
 *
 * - Same key, different method/path/body -> 400 IDEMPOTENCY_KEY_REUSED.
 * - Same key while the first request is still running -> 409 IDEMPOTENCY_IN_PROGRESS.
 * - 5xx responses are not stored (the key is freed), so the client can retry.
 * - Without the header the request runs normally.
 *
 * This is the replay layer. Double charges and double bookings are also prevented underneath by
 * database constraints (one active payment per reservation; one booking per seat).
 */
export const idempotent: RequestHandler = async (req, res, next) => {
  const key = req.header('Idempotency-Key');
  if (key === undefined) return next();
  if (!/^[\x21-\x7e]{1,255}$/.test(key)) {
    throw new AppError(400, 'BAD_IDEMPOTENCY_KEY', 'Idempotency-Key must be 1-255 printable ASCII characters');
  }
  const userId = req.user!.id;
  const hash = createHash('sha256')
    .update(`${req.method} ${req.baseUrl}${req.path}\n${JSON.stringify(req.body ?? null)}`)
    .digest('hex');

  const claimed = await pool.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash, status) VALUES ($1, $2, $3, 'in_progress')
     ON CONFLICT DO NOTHING RETURNING 1`,
    [userId, key, hash],
  );
  if (!claimed.rowCount) {
    const { rows } = await pool.query(
      `SELECT request_hash, status, response_status, response_body,
              created_at < now() - make_interval(secs => $3) AS abandoned
       FROM idempotency_keys WHERE user_id = $1 AND key = $2`,
      [userId, key, ABANDONED_AFTER_SECONDS],
    );
    const rec = rows[0];
    if (rec && rec.request_hash !== hash) {
      throw new AppError(400, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request');
    }
    if (rec?.status === 'completed') {
      res.set('Idempotent-Replayed', 'true');
      res.status(rec.response_status).json(rec.response_body);
      return;
    }
    const takenOver =
      rec?.abandoned &&
      (
        await pool.query(
          `UPDATE idempotency_keys SET created_at = now()
           WHERE user_id = $1 AND key = $2 AND status = 'in_progress' AND created_at < now() - make_interval(secs => $3)`,
          [userId, key, ABANDONED_AFTER_SECONDS],
        )
      ).rowCount;
    if (!takenOver) {
      throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed');
    }
  }

  // Store the outcome before the client sees it, so a retry after a dropped connection replays it.
  const send = res.json.bind(res);
  res.json = (body: unknown) => {
    const status = res.statusCode;
    const save =
      status >= 500
        ? pool.query(`DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2`, [userId, key])
        : pool.query(
            `UPDATE idempotency_keys SET status = 'completed', response_status = $3, response_body = $4
             WHERE user_id = $1 AND key = $2`,
            [userId, key, status, JSON.stringify(body)],
          );
    save
      .catch((err) => logger.error({ err, key }, 'failed to store idempotency result'))
      .finally(() => send(body));
    return res;
  };
  next();
};
