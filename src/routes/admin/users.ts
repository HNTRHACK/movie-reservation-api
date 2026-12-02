import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { AppError, notFound } from '../../errors';
import { idParam } from '../../lib/http';

export const adminUsersRouter = Router();

export const roleBody = z.object({ role: z.enum(['user', 'admin']) });

adminUsersRouter.patch('/:id/role', async (req, res) => {
  const { id } = idParam.parse(req.params);
  const { role } = roleBody.parse(req.body);
  if (id === req.user!.id && role !== 'admin') {
    throw new AppError(400, 'CANNOT_DEMOTE_SELF', 'Admins cannot demote themselves');
  }
  const { rows } = await pool.query(
    `UPDATE users SET role = $2 WHERE id = $1 RETURNING id, name, email, role, created_at AS "createdAt"`,
    [id, role],
  );
  if (!rows[0]) throw notFound('User');
  res.json({ user: rows[0] });
});
