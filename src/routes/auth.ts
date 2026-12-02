import bcrypt from 'bcrypt';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config';
import { pool } from '../db/pool';
import { AppError } from '../errors';
import { requireAuth, signToken } from '../middleware/auth';
import { issueRefreshToken, revokeRefreshToken, rotateRefreshToken } from '../services/refreshTokens';

export const authRouter = Router();

const limiter = rateLimit({
  windowMs: config.AUTH_RATE_LIMIT_WINDOW_MS,
  limit: config.AUTH_RATE_LIMIT_MAX,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many requests, try again later')),
});

const email = z.email().max(254).transform((e) => e.toLowerCase());
export const signupBody = z.object({
  name: z.string().trim().min(1).max(100),
  email,
  password: z.string().min(8).max(72), // bcrypt only uses the first 72 bytes
});
export const loginBody = z.object({ email, password: z.string().min(1).max(200) });
export const refreshBody = z.object({ refreshToken: z.string().min(1).max(200) });

// Compared against when the email is unknown, so response time does not reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync('timing-equalizer', 4);

const USER_COLUMNS = `id, name, email, role, created_at AS "createdAt"`;

authRouter.post('/signup', limiter, async (req, res) => {
  const body = signupBody.parse(req.body);
  const hash = await bcrypt.hash(body.password, config.BCRYPT_ROUNDS);
  const { rows } = await pool
    .query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3)
       RETURNING ${USER_COLUMNS}`,
      [body.name, body.email, hash],
    )
    .catch((err) => {
      if (err.code === '23505') throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
      throw err;
    });
  const { token: refreshToken } = await issueRefreshToken(rows[0].id);
  res.status(201).json({ user: rows[0], token: signToken(rows[0]), refreshToken });
});

authRouter.post('/login', limiter, async (req, res) => {
  const body = loginBody.parse(req.body);
  const { rows } = await pool.query(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = $1`, [body.email]);
  const ok = await bcrypt.compare(body.password, rows[0]?.password_hash ?? DUMMY_HASH);
  if (!rows[0] || !ok) throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  const { password_hash: _hash, ...user } = rows[0];
  const { token: refreshToken } = await issueRefreshToken(user.id);
  res.json({ token: signToken(user), refreshToken, user });
});

/** Swap a refresh token for a new access token and a new refresh token (the old one stops working). */
authRouter.post('/refresh', limiter, async (req, res) => {
  const { refreshToken } = refreshBody.parse(req.body);
  const rotated = await rotateRefreshToken(refreshToken);
  const { rows } = await pool.query(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [rotated.userId]);
  res.json({ token: signToken(rows[0]), refreshToken: rotated.refreshToken, user: rows[0] });
});

/** Revoke a refresh token. Works without an access token, which may already have expired. */
authRouter.post('/logout', async (req, res) => {
  const { refreshToken } = refreshBody.parse(req.body);
  await revokeRefreshToken(refreshToken);
  res.status(204).end();
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});
