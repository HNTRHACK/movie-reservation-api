import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { logger } from './logger';

export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);

interface PgError extends Error {
  code?: string;
  detail?: string;
  constraint?: string;
}

/** Maps a Postgres error to an HTTP error, or returns undefined if it is not one we expect. */
function fromPg(err: PgError): AppError | undefined {
  switch (err.code) {
    case '23505':
      return new AppError(409, 'CONFLICT', 'A record with these values already exists', {
        constraint: err.constraint,
        detail: err.detail,
      });
    case '23P01':
      return new AppError(409, 'OVERLAP', 'Conflicts with an existing record (overlapping time range)', {
        constraint: err.constraint,
      });
    case '23503':
      return err.detail?.includes('is still referenced')
        ? new AppError(409, 'IN_USE', 'Record is still referenced by other records', { detail: err.detail })
        : new AppError(400, 'INVALID_REFERENCE', 'Referenced record does not exist', { detail: err.detail });
    case '23514':
      return new AppError(400, 'CHECK_VIOLATION', 'Value violates a database check', { constraint: err.constraint });
    case '22P02':
    case '22007':
    case '22008':
      return new AppError(400, 'BAD_REQUEST', err.message);
    // Raised by our own triggers (see migrations): business rules enforced in the database.
    case 'MR409':
      return new AppError(409, 'CONFLICT', err.message);
    case 'MR400':
      return new AppError(400, 'BUSINESS_RULE', err.message);
    default:
      return undefined;
  }
}

export const notFoundHandler: RequestHandler = (req, _res, next) =>
  next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`));

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  let appErr: AppError;
  if (err instanceof AppError) appErr = err;
  else if (err instanceof ZodError)
    appErr = new AppError(
      400,
      'VALIDATION_ERROR',
      'Request validation failed',
      err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  else if (err?.type === 'entity.parse.failed') appErr = new AppError(400, 'BAD_REQUEST', 'Malformed JSON body');
  // Other body-parser errors (413 too large, 415 unsupported charset, ...) carry their own 4xx status.
  else if (err?.expose && err.status >= 400 && err.status < 500)
    appErr = new AppError(err.status, 'BAD_REQUEST', err.message);
  else appErr = fromPg(err) ?? new AppError(500, 'INTERNAL', 'Internal server error');

  if (appErr.status >= 500) (req.log ?? logger).error({ err }, 'unhandled error');
  res.status(appErr.status).json({
    error: { code: appErr.code, message: appErr.message, ...(appErr.details !== undefined && { details: appErr.details }) },
  });
};
