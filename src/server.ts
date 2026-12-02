import { createApp } from './app';
import { config } from './config';
import { pool } from './db/pool';
import { startJobs } from './jobs';
import { logger } from './logger';

const server = createApp().listen(config.PORT, () => logger.info({ port: config.PORT }, 'API listening'));
const stopJobs = config.JOBS_ENABLED ? startJobs() : () => undefined;

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    logger.info({ signal }, 'shutting down');
    stopJobs();
    server.close(() => void pool.end().then(() => process.exit(0)));
  });
}
