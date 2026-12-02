import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool';
import { AppError, notFound } from '../errors';
import { idParam, pageQuery, paginated } from '../lib/http';

export const genresRouter = Router();
export const adminGenresRouter = Router();

export const genresQuery = pageQuery.extend({ limit: pageQuery.shape.limit.removeDefault().default(100) });

export const genreBody = z.object({ name: z.string().trim().min(1).max(50) });
const duplicate = (err: { code?: string }) => {
  if (err.code === '23505') throw new AppError(409, 'GENRE_EXISTS', 'A genre with this name already exists');
  throw err;
};

genresRouter.get('/', async (req, res) => {
  const q = genresQuery.parse(req.query);
  res.json(await paginated(`SELECT id, name FROM genres ORDER BY name`, [], q));
});

adminGenresRouter.post('/', async (req, res) => {
  const { name } = genreBody.parse(req.body);
  const { rows } = await pool.query(`INSERT INTO genres (name) VALUES ($1) RETURNING id, name`, [name]).catch(duplicate);
  res.status(201).json({ genre: rows[0] });
});

adminGenresRouter.patch('/:id', async (req, res) => {
  const { id } = idParam.parse(req.params);
  const { name } = genreBody.parse(req.body);
  const { rows } = await pool
    .query(`UPDATE genres SET name = $2 WHERE id = $1 RETURNING id, name`, [id, name])
    .catch(duplicate);
  if (!rows[0]) throw notFound('Genre');
  res.json({ genre: rows[0] });
});

// Deleting a genre just untags its movies (movie_genres cascades).
adminGenresRouter.delete('/:id', async (req, res) => {
  const { id } = idParam.parse(req.params);
  const { rowCount } = await pool.query(`DELETE FROM genres WHERE id = $1`, [id]);
  if (!rowCount) throw notFound('Genre');
  res.status(204).end();
});
