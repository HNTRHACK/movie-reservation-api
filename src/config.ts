import { z } from 'zod';

// Load .env when present (Node >= 20.12). A clean checkout works on the defaults below.
try {
  process.loadEnvFile();
} catch {
  /* no .env file */
}

const isProd = process.env.NODE_ENV === 'production';
const devDefault = (value: string) => (isProd ? z.string().min(1) : z.string().min(1).default(value));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().default('postgres://movie:movie@localhost:5432/movies'),
  TEST_DATABASE_URL: z.string().default('postgres://movie:movie@localhost:5432/movies_test'),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  JWT_SECRET: devDefault('dev-only-secret-change-me-0123456789'),
  // Access token lifetime (short; clients renew with the refresh token).
  JWT_EXPIRES_IN: z.string().default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),
  AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  CORS_ORIGIN: z.string().default('*'),
  // Express 'trust proxy' hop count; 0 trusts no proxy. Production defaults to 1 (one hosting proxy, e.g. Render).
  TRUST_PROXY: z.coerce.number().int().min(0).default(isProd ? 1 : 0),
  // start:prod loads the demo data when this is true and the database has no movies.
  SEED_DEMO: z.stringbool().default(false),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  DEFAULT_TZ: z.string().default('Asia/Kolkata'),
  // How long POST /showtimes/:id/holds reserves seats during checkout.
  HOLD_TTL_SECONDS: z.coerce.number().int().min(10).max(3600).default(480),
  // Background jobs (hold cleanup, ...) run inside the API process unless disabled. Off in tests.
  // Payments. Only the mock provider ships; see src/payments for adding a real one.
  PAYMENT_PROVIDER: z.enum(['mock']).default('mock'),
  CURRENCY: z.string().length(3).default('INR'),
  // How long an unpaid (pending_payment) reservation keeps its seats.
  PAYMENT_TTL_SECONDS: z.coerce.number().int().min(30).max(86_400).default(600),
  // Idempotency-Key records are kept this long, then deleted by the cleanup job.
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().positive().default(24),
  // Email. The SMTP mailer is used only when SMTP_HOST is set; otherwise emails are logged (ConsoleMailer).
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z.stringbool().default(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  MAIL_FROM: z.string().default('Movie Reservations <no-reply@example.com>'),
  // Outbox worker: how often it polls, and the reminder lead time before a showtime.
  OUTBOX_POLL_SECONDS: z.coerce.number().int().positive().default(5),
  REMINDER_LEAD_MINUTES: z.coerce.number().int().positive().default(120),
  JOBS_ENABLED: z.stringbool().default(process.env.NODE_ENV !== 'test'),
  CLEANUP_INTERVAL_SECONDS: z.coerce.number().int().positive().default(60),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ADMIN_NAME: z.string().default('Admin'),
  ADMIN_EMAIL: devDefault('admin@example.com'),
  ADMIN_PASSWORD: devDefault('Admin@12345'),
});

export const config = schema.parse(process.env);
export type Config = typeof config;
