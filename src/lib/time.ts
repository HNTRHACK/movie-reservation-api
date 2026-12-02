import { z } from 'zod';
import { config } from '../config';

const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** IANA time zone used to interpret YYYY-MM-DD query params. Defaults to Asia/Kolkata. */
export const tz = z.string().max(64).refine(isTimeZone, 'Unknown time zone').default(config.DEFAULT_TZ);

/** Inclusive local-date range (`from`..`to`, both YYYY-MM-DD, either optional). */
export const dateRangeShape = { from: z.iso.date().optional(), to: z.iso.date().optional(), tz };
export const validRange = (r: { from?: string; to?: string }) => !r.from || !r.to || r.from <= r.to;
export const rangeError = { message: 'from must be on or before to', path: ['from'] };

/**
 * SQL predicate: `col` falls inside the local days [from 00:00, to + 1 day 00:00) in time zone `tzParam`.
 * Arguments are SQL placeholders such as '$1'; a NULL bound means unbounded.
 */
export const inLocalDays = (col: string, fromParam: string, toParam: string, tzParam: string) =>
  `(${fromParam}::date IS NULL OR ${col} >= ${fromParam}::date::timestamp AT TIME ZONE ${tzParam}::text)
   AND (${toParam}::date IS NULL OR ${col} < (${toParam}::date + 1)::timestamp AT TIME ZONE ${tzParam}::text)`;
