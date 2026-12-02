import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { pool } from '../db/pool';
import { AppError } from '../errors';

export type Role = 'user' | 'admin';
export interface AuthUser {
  id: number;
  name: string;
  email: string;
  role: Role;
  createdAt: Date;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export const signToken = (user: Pick<AuthUser, 'id' | 'role'>) =>
  jwt.sign({ role: user.role }, config.JWT_SECRET, {
    subject: String(user.id),
    algorithm: 'HS256',
    expiresIn: config.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });

const unauthorized = (message = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', message);

/**
 * Verifies the Bearer JWT and loads the user from the database on every request,
 * so role changes and deleted accounts take effect immediately rather than at token expiry.
 */
export const requireAuth: RequestHandler = async (req, _res, next) => {
  const [scheme, token] = (req.headers.authorization ?? '').split(' ');
  if (scheme !== 'Bearer' || !token) throw unauthorized();
  let sub: string | undefined;
  try {
    sub = (jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload).sub;
  } catch {
    throw unauthorized('Invalid or expired token');
  }
  const { rows } = await pool.query(`SELECT id, name, email, role, created_at AS "createdAt" FROM users WHERE id = $1`, [
    Number(sub) || 0,
  ]);
  if (!rows[0]) throw unauthorized('Invalid or expired token');
  req.user = rows[0];
  next();
};

export const requireRole =
  (role: Role): RequestHandler =>
  (req, _res, next) => {
    if (req.user?.role !== role) throw new AppError(403, 'FORBIDDEN', 'You do not have access to this resource');
    next();
  };
