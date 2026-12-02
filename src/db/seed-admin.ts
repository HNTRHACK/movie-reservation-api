import bcrypt from 'bcrypt';
import type { PoolClient } from 'pg';
import { config } from '../config';
import { pool } from './pool';

/**
 * Creates the admin from ADMIN_NAME / ADMIN_EMAIL / ADMIN_PASSWORD, or, if that email exists,
 * makes it an admin and resets its password to ADMIN_PASSWORD. Safe to run in production.
 */
export async function upsertAdmin(db: Pick<PoolClient, 'query'> = pool) {
  const hash = await bcrypt.hash(config.ADMIN_PASSWORD, config.BCRYPT_ROUNDS);
  const { rows } = await db.query(
    `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (email) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash
     RETURNING id, email`,
    [config.ADMIN_NAME, config.ADMIN_EMAIL, hash],
  );
  return rows[0] as { id: number; email: string };
}

if (require.main === module) {
  upsertAdmin()
    .then((a) => console.log(`Admin ready: ${a.email} (id ${a.id})`))
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
