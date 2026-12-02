import type { PoolClient } from 'pg';

export interface NewHall {
  name: string;
  totalRows: number;
  seatsPerRow: number;
  /** Rows at the back of the hall that are premium (just in front of the recliner rows). */
  premiumRows: number;
  /** Rows at the very back that are recliners. */
  reclinerRows: number;
}

/** Inserts a hall and generates its seat grid (rows A.., seats 1..n). Run inside a transaction. */
export async function createHall(client: PoolClient, h: NewHall) {
  const { rows } = await client.query(
    `INSERT INTO halls (name, total_rows, seats_per_row) VALUES ($1, $2, $3) RETURNING *`,
    [h.name, h.totalRows, h.seatsPerRow],
  );
  const hall = rows[0];
  await client.query(
    `INSERT INTO seats (hall_id, row_label, seat_number, seat_type)
     SELECT $1, chr(64 + r), n,
            CASE WHEN r > $2 - $4 THEN 'recliner'
                 WHEN r > $2 - $4 - $3 THEN 'premium'
                 ELSE 'regular' END::seat_type
     FROM generate_series(1, $2::int) AS r, generate_series(1, $5::int) AS n`,
    [hall.id, h.totalRows, h.premiumRows, h.reclinerRows, h.seatsPerRow],
  );
  return hall;
}
