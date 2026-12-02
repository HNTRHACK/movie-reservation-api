import pg from 'pg';
import { config } from '../src/config';
import { migrate } from '../src/db/migrate';

/** Recreates the test database schema from scratch and applies all migrations. */
export default async function setup() {
  const testUrl = new URL(config.TEST_DATABASE_URL);
  const dbName = testUrl.pathname.slice(1);
  const adminUrl = new URL(config.TEST_DATABASE_URL);
  adminUrl.pathname = '/postgres';

  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, '')}"`);
  await admin.end();

  const client = new pg.Client({ connectionString: config.TEST_DATABASE_URL });
  await client.connect();
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await client.end();

  await migrate(config.TEST_DATABASE_URL);
}
