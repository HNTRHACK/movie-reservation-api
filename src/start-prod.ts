// Production entry for hosts without a pre-deploy step (e.g. Render free): migrate, ensure the admin,
// optionally load demo data, then serve. Every step is idempotent, so it runs on every boot.
import { config } from './config';
import { migrate } from './db/migrate';
import { upsertAdmin } from './db/seed-admin';
import { seedDemo } from './db/seed-demo';
import { logger } from './logger';

async function main() {
  await migrate(config.DATABASE_URL);
  const admin = await upsertAdmin();
  logger.info({ email: admin.email }, 'admin ready');
  if (config.SEED_DEMO) {
    // Demo data is optional: a failure (e.g. a name clash with existing rows) rolls back and must not block startup.
    await seedDemo().then(
      (seeded) => logger.info({ seeded }, seeded ? 'demo data loaded' : 'demo data skipped: movies already exist'),
      (err) => logger.error({ err }, 'demo seed failed; starting without it'),
    );
  }
  require('./server'); // loaded last: importing it starts the HTTP server and the background jobs
}

main().catch((err) => {
  logger.fatal({ err }, 'startup failed');
  process.exit(1);
});
