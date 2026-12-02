import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool';
import { AppError, notFound } from '../errors';
import { id, idParam, pageQuery, paginated } from '../lib/http';

export const moviesRouter = Router();
export const adminMoviesRouter = Router();

const MOVIE_SELECT = `
  SELECT m.id, m.title, m.description, m.poster_url AS "posterUrl",
         m.duration_minutes AS "durationMinutes", m.rating, m.release_date AS "releaseDate",
         m.created_at AS "createdAt", m.deleted_at AS "deletedAt",
         coalesce((SELECT json_agg(json_build_object('id', g.id, 'name', g.name) ORDER BY g.name)
                   FROM movie_genres mg JOIN genres g ON g.id = mg.genre_id
                   WHERE mg.movie_id = m.id), '[]') AS genres
  FROM movies m`;

export const listQuery = pageQuery.extend({
  genre: z.string().trim().min(1).max(50).optional(), // genre name (case-insensitive) or id
  search: z.string().trim().min(1).max(100).optional(),
});

/** Escapes LIKE wildcards so a search for "100%" matches literally. */
const likeEscape = (s: string) => s.replace(/[\\%_]/g, '\\$&');

async function listMovies(query: unknown, includeDeleted: boolean) {
  const q = listQuery.parse(query);
  return paginated(
    `${MOVIE_SELECT}
     WHERE ($1 OR m.deleted_at IS NULL)
       AND ($2::text IS NULL OR EXISTS (
             SELECT 1 FROM movie_genres mg JOIN genres g ON g.id = mg.genre_id
             WHERE mg.movie_id = m.id AND (lower(g.name::text) = lower($2) OR g.id::text = $2)))
       AND ($3::text IS NULL OR m.title ILIKE '%' || $3 || '%')
     ORDER BY m.title, m.id`,
    [includeDeleted, q.genre ?? null, q.search ? likeEscape(q.search) : null],
    q,
  );
}

async function getMovie(movieId: number, includeDeleted: boolean) {
  const { rows } = await pool.query(`${MOVIE_SELECT} WHERE m.id = $1 AND ($2 OR m.deleted_at IS NULL)`, [
    movieId,
    includeDeleted,
  ]);
  if (!rows[0]) throw notFound('Movie');
  return rows[0];
}

// ------------------------------------------------------------------ public
moviesRouter.get('/', async (req, res) => {
  const { data, pagination } = await listMovies(req.query, false);
  res.json({ data: data.map(({ deletedAt: _d, ...m }) => m), pagination });
});

moviesRouter.get('/:id', async (req, res) => {
  const { deletedAt: _d, ...movie } = await getMovie(idParam.parse(req.params).id, false);
  res.json({ movie });
});

// ------------------------------------------------------------------ admin
const movieFields = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000),
  posterUrl: z.url().max(2000).nullable(),
  durationMinutes: z.number().int().min(1).max(600),
  rating: z.string().trim().min(1).max(10).nullable(),
  releaseDate: z.iso.date().nullable(),
  genreIds: z.array(id).max(20),
});
export const movieBody = movieFields.extend({
  description: movieFields.shape.description.default(''),
  posterUrl: movieFields.shape.posterUrl.optional(),
  rating: movieFields.shape.rating.optional(),
  releaseDate: movieFields.shape.releaseDate.optional(),
  genreIds: movieFields.shape.genreIds.default([]),
});
// Built from the default-free fields: zod 4 applies .default() even inside .partial(), which would
// silently reset omitted fields on PATCH.
export const movieUpdate = movieFields.partial().refine((b) => Object.keys(b).length > 0, 'Provide at least one field');

async function setGenres(client: import('pg').PoolClient, movieId: number, genreIds: number[]) {
  await client.query(`DELETE FROM movie_genres WHERE movie_id = $1`, [movieId]);
  await client.query(
    `INSERT INTO movie_genres (movie_id, genre_id) SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING`,
    [movieId, genreIds],
  );
}

adminMoviesRouter.get('/', async (req, res) => {
  res.json(await listMovies(req.query, true));
});

adminMoviesRouter.get('/:id', async (req, res) => {
  res.json({ movie: await getMovie(idParam.parse(req.params).id, true) });
});

adminMoviesRouter.post('/', async (req, res) => {
  const b = movieBody.parse(req.body);
  const movieId = await withTransaction(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO movies (title, description, poster_url, duration_minutes, rating, release_date)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [b.title, b.description, b.posterUrl ?? null, b.durationMinutes, b.rating ?? null, b.releaseDate ?? null],
    );
    await setGenres(c, rows[0].id, b.genreIds);
    return rows[0].id as number;
  });
  res.status(201).json({ movie: await getMovie(movieId, true) });
});

adminMoviesRouter.patch('/:id', async (req, res) => {
  const { id: movieId } = idParam.parse(req.params);
  const b = movieUpdate.parse(req.body);
  await withTransaction(async (c) => {
    // COALESCE keeps current values for omitted fields; `has` distinguishes "omitted" from explicit null.
    const has = (k: keyof typeof b) => k in b;
    const { rowCount } = await c.query(
      `UPDATE movies SET
         title = coalesce($2, title),
         description = coalesce($3, description),
         poster_url = CASE WHEN $4 THEN $5 ELSE poster_url END,
         duration_minutes = coalesce($6, duration_minutes),
         rating = CASE WHEN $7 THEN $8 ELSE rating END,
         release_date = CASE WHEN $9 THEN $10::date ELSE release_date END
       WHERE id = $1 AND deleted_at IS NULL`,
      [
        movieId, b.title ?? null, b.description ?? null,
        has('posterUrl'), b.posterUrl ?? null, b.durationMinutes ?? null,
        has('rating'), b.rating ?? null, has('releaseDate'), b.releaseDate ?? null,
      ],
    ).catch((err) => {
      // A longer duration re-computes future showtimes' ends_at (migration 002) and may now overlap.
      if (err.code === '23P01') {
        throw new AppError(409, 'SHOWTIME_OVERLAP', 'New duration would make a future showtime overlap the next one in its hall');
      }
      throw err;
    });
    if (!rowCount) throw notFound('Movie');
    if (b.genreIds) await setGenres(c, movieId, b.genreIds);
  });
  res.json({ movie: await getMovie(movieId, true) });
});

/**
 * Soft delete (rule 7). Locks the movie's future showtimes so a concurrent booking can't slip in
 * between the check and the delete; reservations lock the same showtime row.
 */
adminMoviesRouter.delete('/:id', async (req, res) => {
  const { id: movieId } = idParam.parse(req.params);
  await withTransaction(async (c) => {
    const movie = await c.query(`SELECT id FROM movies WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [movieId]);
    if (!movie.rowCount) throw notFound('Movie');
    await c.query(`SELECT id FROM showtimes WHERE movie_id = $1 AND starts_at > now() FOR UPDATE`, [movieId]);
    const { rows: blocking } = await c.query(
      `SELECT DISTINCT s.id FROM showtimes s
       JOIN reservation_seats rs ON rs.showtime_id = s.id AND rs.status IN ('confirmed', 'pending_payment')
       WHERE s.movie_id = $1 AND s.starts_at > now() ORDER BY s.id`,
      [movieId],
    );
    if (blocking.length) {
      throw new AppError(409, 'MOVIE_HAS_RESERVATIONS', 'Movie has future showtimes with confirmed reservations', {
        showtimeIds: blocking.map((r) => r.id),
      });
    }
    // Its remaining future showtimes have no bookings; cancel them so the halls free up.
    await c.query(
      `UPDATE showtimes SET status = 'cancelled' WHERE movie_id = $1 AND starts_at > now() AND status <> 'cancelled'`,
      [movieId],
    );
    await c.query(`UPDATE movies SET deleted_at = now() WHERE id = $1`, [movieId]);
  });
  res.status(204).end();
});
