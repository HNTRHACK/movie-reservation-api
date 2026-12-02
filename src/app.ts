import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { config } from './config';
import { pool } from './db/pool';
import { errorHandler, notFoundHandler } from './errors';
import { logger } from './logger';
import { buildOpenApi } from './openapi';
import swaggerUi from 'swagger-ui-express';
import { adminRouter } from './routes/admin';
import { authRouter } from './routes/auth';
import { genresRouter } from './routes/genres';
import { holdsRouter } from './routes/holds';
import { moviesRouter } from './routes/movies';
import { reservationsRouter } from './routes/reservations';
import { showtimesRouter } from './routes/showtimes';

export function createApp() {
  const app = express();
  // Only trust X-Forwarded-For behind a known proxy; otherwise clients could spoof it to dodge the rate limit.
  if (config.TRUST_PROXY) app.set('trust proxy', config.TRUST_PROXY);
  app.use(helmet());
  app.use(cors({ origin: config.CORS_ORIGIN === '*' ? '*' : config.CORS_ORIGIN.split(',') }));
  app.use(express.json({ limit: '100kb' }));
  app.use(pinoHttp({ logger }));

  app.get('/health', async (_req, res) => {
    const db = await pool.query('SELECT 1').then(
      () => 'ok',
      () => 'down',
    );
    res.status(db === 'ok' ? 200 : 503).json({ status: db === 'ok' ? 'ok' : 'degraded', db });
  });

  // API docs: OpenAPI 3.1 generated from the zod schemas, plus Swagger UI.
  const spec = buildOpenApi();
  app.get('/docs/openapi.json', (_req, res) => {
    res.json(spec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(spec, { customSiteTitle: 'Movie Reservation API' }));

  app.use('/auth', authRouter);
  app.use('/movies', moviesRouter);
  app.use('/genres', genresRouter);
  app.use('/showtimes', showtimesRouter);
  app.use('/reservations', reservationsRouter);
  app.use('/holds', holdsRouter);
  app.use('/admin', adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
