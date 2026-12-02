import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { config } from '../config';
import { pool, withTransaction } from '../db/pool';
import { AppError } from '../errors';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const invalid = () => new AppError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token is invalid or expired');

/** Creates a refresh token (256 random bits) in `familyId`, or in a new family for a fresh login. */
export async function issueRefreshToken(userId: number, familyId: string = randomUUID(), db: Pick<PoolClient, 'query'> = pool) {
  const token = randomBytes(32).toString('base64url');
  const { rows } = await db.query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(days => $4)) RETURNING id`,
    [userId, familyId, hash(token), config.REFRESH_TOKEN_TTL_DAYS],
  );
  return { token, id: rows[0].id as string };
}

/**
 * Rotates a refresh token: the presented one is retired and a new one in the same family is returned.
 * The row lock serialises concurrent refreshes of one token, so at most one of them wins.
 * Presenting a token that was already rotated means it was copied: the whole family is revoked
 * (committed even though the request fails) so neither the thief nor the victim can continue.
 */
export async function rotateRefreshToken(token: string) {
  const outcome = await withTransaction(async (c) => {
    const { rows } = await c.query(
      `SELECT id, user_id, family_id, revoked_reason, expires_at <= now() AS expired
       FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE`,
      [hash(token)],
    );
    const row = rows[0];
    if (!row) return { ok: false as const };
    if (row.revoked_reason === 'rotated') {
      await c.query(
        `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'reuse'
         WHERE family_id = $1 AND revoked_at IS NULL`,
        [row.family_id],
      );
      return { ok: false as const, reuse: true };
    }
    if (row.revoked_reason || row.expired) return { ok: false as const };

    const next = await issueRefreshToken(row.user_id, row.family_id, c);
    await c.query(
      `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'rotated', replaced_by = $2 WHERE id = $1`,
      [row.id, next.id],
    );
    return { ok: true as const, userId: row.user_id as number, refreshToken: next.token };
  });
  if (!outcome.ok) {
    if (outcome.reuse) {
      throw new AppError(401, 'REFRESH_TOKEN_REUSED', 'Refresh token was already used; all sessions from this login were signed out');
    }
    throw invalid();
  }
  return outcome;
}

/** Logout: revokes the presented token. Unknown or already-revoked tokens are ignored. */
export async function revokeRefreshToken(token: string) {
  await pool.query(
    `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'logout'
     WHERE token_hash = $1 AND revoked_at IS NULL`,
    [hash(token)],
  );
}
