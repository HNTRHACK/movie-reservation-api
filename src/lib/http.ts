import { z } from 'zod';
import { pool } from '../db/pool';

export const id = z.coerce.number().int().positive().max(2_147_483_647);
export const idParam = z.object({ id });

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type Page = z.infer<typeof pageQuery>;

/**
 * Runs `sql` (which must end with its ORDER BY) once for the total and once for the requested page.
 * Returns the standard list envelope: { data, pagination }.
 */
export async function paginated<T = Record<string, unknown>>(sql: string, params: unknown[], { page, limit }: Page) {
  const n = params.length;
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM (${sql}) q`, params),
    pool.query(`${sql} LIMIT $${n + 1} OFFSET $${n + 2}`, [...params, limit, (page - 1) * limit]),
  ]);
  const total: number = count.rows[0].total;
  return { data: rows.rows as T[], pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}
