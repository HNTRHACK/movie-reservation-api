import { z } from 'zod';
import { idParam, pageQuery } from './lib/http';
import { adminReservationsQuery } from './routes/admin/reservations';
import { occupancyQuery, revenueQuery, topMoviesQuery } from './routes/admin/reports';
import { hallBody, hallRenameBody, seatParams, seatTypeBody } from './routes/admin/halls';
import { roleBody } from './routes/admin/users';
import { loginBody, refreshBody, signupBody } from './routes/auth';
import { genreBody, genresQuery } from './routes/genres';
import { holdBody, holdIdParam } from './routes/holds';
import { listQuery, movieBody, movieUpdate } from './routes/movies';
import { direct, fromHold, myReservationsQuery, payBody } from './routes/reservations';
import { adminShowtimesQuery, byDateQuery, createBody, updateBody } from './routes/showtimes';

/**
 * OpenAPI 3.1 document built from the same zod schemas the handlers validate with, so the request
 * shapes in the docs can't drift from the code. tests/openapi.test.ts checks that every route in
 * src/routes is listed here and vice versa.
 */
type Op = {
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
  tag: string;
  summary: string;
  auth?: 'user' | 'admin';
  params?: z.ZodObject;
  query?: z.ZodType;
  body?: z.ZodType;
  idempotent?: boolean;
  responses: Record<number, string>;
};

const reserveBody = z.union([direct, fromHold]);

const OPS: Op[] = [
  { method: 'get', path: '/health', tag: 'System', summary: 'Liveness and database check', responses: { 200: 'OK', 503: 'Database down' } },

  { method: 'post', path: '/auth/signup', tag: 'Auth', summary: 'Create an account; returns access + refresh tokens', body: signupBody, responses: { 201: 'Created', 400: 'Invalid input', 409: 'Email taken', 429: 'Rate limited' } },
  { method: 'post', path: '/auth/login', tag: 'Auth', summary: 'Log in; returns a 15-minute access token and a refresh token', body: loginBody, responses: { 200: 'OK', 401: 'Invalid credentials', 429: 'Rate limited' } },
  { method: 'post', path: '/auth/refresh', tag: 'Auth', summary: 'Rotate a refresh token; reusing an old one revokes the whole login', body: refreshBody, responses: { 200: 'New token pair', 401: 'Invalid, expired or reused refresh token' } },
  { method: 'post', path: '/auth/logout', tag: 'Auth', summary: 'Revoke a refresh token', body: refreshBody, responses: { 204: 'Revoked' } },
  { method: 'get', path: '/auth/me', tag: 'Auth', summary: 'Current user', auth: 'user', responses: { 200: 'OK' } },

  { method: 'get', path: '/movies', tag: 'Browse', summary: 'List active movies (filter by genre name/id, title search)', query: listQuery, responses: { 200: 'Paginated list' } },
  { method: 'get', path: '/movies/{id}', tag: 'Browse', summary: 'One active movie', params: idParam, responses: { 200: 'OK', 404: 'Not found' } },
  { method: 'get', path: '/genres', tag: 'Browse', summary: 'List genres', query: genresQuery, responses: { 200: 'Paginated list' } },
  { method: 'get', path: '/showtimes', tag: 'Browse', summary: 'Movies with their showtimes on a local date (Asia/Kolkata unless tz)', query: byDateQuery, responses: { 200: 'Paginated list of movies with showtimes' } },
  { method: 'get', path: '/showtimes/{id}/seats', tag: 'Browse', summary: 'Seat map: every seat with type, price and status (available | taken | held)', params: idParam, responses: { 200: 'OK', 404: 'Not found' } },

  { method: 'post', path: '/showtimes/{id}/holds', tag: 'Booking', summary: 'Hold seats for HOLD_TTL_SECONDS during checkout', auth: 'user', params: idParam, body: holdBody, responses: { 201: 'holdId + expiresAt', 400: 'Invalid seats', 409: 'Seats taken/held, or showtime started' } },
  { method: 'delete', path: '/holds/{id}', tag: 'Booking', summary: 'Release your hold early', auth: 'user', params: holdIdParam, responses: { 204: 'Released', 403: 'Not yours', 404: 'Not found' } },
  { method: 'post', path: '/reservations', tag: 'Booking', summary: 'Reserve seats ({ showtimeId, seatIds } or { holdId }); starts as pending_payment', auth: 'user', body: reserveBody, idempotent: true, responses: { 201: 'Created (pending_payment)', 400: 'Invalid input', 403: 'Hold not yours', 404: 'Showtime/hold not found', 409: 'Seats taken/held, hold expired, showtime started' } },
  { method: 'get', path: '/reservations/me', tag: 'Booking', summary: 'Your reservations', auth: 'user', query: myReservationsQuery, responses: { 200: 'Paginated list' } },
  { method: 'get', path: '/reservations/{id}', tag: 'Booking', summary: 'One of your reservations', auth: 'user', params: idParam, responses: { 200: 'OK', 403: 'Not yours', 404: 'Not found' } },
  { method: 'post', path: '/reservations/{id}/pay', tag: 'Booking', summary: 'Pay for a pending reservation', auth: 'user', params: idParam, body: payBody, idempotent: true, responses: { 200: 'Paid (confirmed)', 402: 'Payment declined (reservation failed, seats freed)', 403: 'Not yours', 409: 'Already paid, expired or not payable', 502: 'Provider did not respond' } },
  { method: 'delete', path: '/reservations/{id}', tag: 'Booking', summary: 'Cancel your reservation before the show (refunds if paid)', auth: 'user', params: idParam, responses: { 200: 'Cancelled', 403: 'Not yours', 409: 'Started, already cancelled, or payment in progress' } },

  { method: 'patch', path: '/admin/users/{id}/role', tag: 'Admin', summary: 'Promote or demote a user', auth: 'admin', params: idParam, body: roleBody, responses: { 200: 'OK', 400: 'Cannot demote yourself', 404: 'Not found' } },
  { method: 'get', path: '/admin/movies', tag: 'Admin', summary: 'List movies including soft-deleted', auth: 'admin', query: listQuery, responses: { 200: 'Paginated list' } },
  { method: 'post', path: '/admin/movies', tag: 'Admin', summary: 'Create a movie', auth: 'admin', body: movieBody, responses: { 201: 'Created', 400: 'Invalid input' } },
  { method: 'get', path: '/admin/movies/{id}', tag: 'Admin', summary: 'One movie (including deleted)', auth: 'admin', params: idParam, responses: { 200: 'OK', 404: 'Not found' } },
  { method: 'patch', path: '/admin/movies/{id}', tag: 'Admin', summary: 'Update a movie (partial)', auth: 'admin', params: idParam, body: movieUpdate, responses: { 200: 'OK', 404: 'Not found', 409: 'New duration would overlap a showtime' } },
  { method: 'delete', path: '/admin/movies/{id}', tag: 'Admin', summary: 'Soft-delete a movie and cancel its future showtimes', auth: 'admin', params: idParam, responses: { 204: 'Deleted', 409: 'Future showtimes have reservations' } },
  { method: 'post', path: '/admin/genres', tag: 'Admin', summary: 'Create a genre', auth: 'admin', body: genreBody, responses: { 201: 'Created', 409: 'Exists' } },
  { method: 'patch', path: '/admin/genres/{id}', tag: 'Admin', summary: 'Rename a genre', auth: 'admin', params: idParam, body: genreBody, responses: { 200: 'OK', 404: 'Not found', 409: 'Exists' } },
  { method: 'delete', path: '/admin/genres/{id}', tag: 'Admin', summary: 'Delete a genre', auth: 'admin', params: idParam, responses: { 204: 'Deleted', 404: 'Not found' } },
  { method: 'get', path: '/admin/halls', tag: 'Admin', summary: 'List halls with capacity', auth: 'admin', query: pageQuery, responses: { 200: 'Paginated list' } },
  { method: 'post', path: '/admin/halls', tag: 'Admin', summary: 'Create a hall; its seats are generated', auth: 'admin', body: hallBody, responses: { 201: 'Created', 409: 'Exists' } },
  { method: 'get', path: '/admin/halls/{id}', tag: 'Admin', summary: 'Hall with its seats', auth: 'admin', params: idParam, responses: { 200: 'OK', 404: 'Not found' } },
  { method: 'patch', path: '/admin/halls/{id}', tag: 'Admin', summary: 'Rename a hall', auth: 'admin', params: idParam, body: hallRenameBody, responses: { 200: 'OK', 404: 'Not found' } },
  { method: 'delete', path: '/admin/halls/{id}', tag: 'Admin', summary: 'Delete an unused hall', auth: 'admin', params: idParam, responses: { 204: 'Deleted', 409: 'In use' } },
  { method: 'patch', path: '/admin/halls/{id}/seats/{seatId}', tag: 'Admin', summary: "Change a seat's type", auth: 'admin', params: seatParams, body: seatTypeBody, responses: { 200: 'OK', 404: 'Not found' } },
  { method: 'get', path: '/admin/showtimes', tag: 'Admin', summary: 'List showtimes', auth: 'admin', query: adminShowtimesQuery, responses: { 200: 'Paginated list' } },
  { method: 'post', path: '/admin/showtimes', tag: 'Admin', summary: 'Create a showtime (ends_at = start + duration + 15 min)', auth: 'admin', body: createBody, responses: { 201: 'Created', 409: 'Overlaps another showtime in the hall' } },
  { method: 'get', path: '/admin/showtimes/{id}', tag: 'Admin', summary: 'One showtime', auth: 'admin', params: idParam, responses: { 200: 'OK', 404: 'Not found' } },
  { method: 'patch', path: '/admin/showtimes/{id}', tag: 'Admin', summary: 'Update a showtime', auth: 'admin', params: idParam, body: updateBody, responses: { 200: 'OK', 409: 'Overlap, started, cancelled, or has reservations' } },
  { method: 'delete', path: '/admin/showtimes/{id}', tag: 'Admin', summary: 'Cancel a showtime without reservations', auth: 'admin', params: idParam, responses: { 204: 'Cancelled', 409: 'Has reservations' } },
  { method: 'get', path: '/admin/reservations', tag: 'Admin', summary: 'All reservations, filterable', auth: 'admin', query: adminReservationsQuery, responses: { 200: 'Paginated list' } },
  { method: 'get', path: '/admin/reports/revenue', tag: 'Reports', summary: 'Captured payments minus refunds, by day / movie / hall', auth: 'admin', query: revenueQuery, responses: { 200: 'OK' } },
  { method: 'get', path: '/admin/reports/occupancy', tag: 'Reports', summary: 'Per-showtime capacity, seats sold, occupancy % and revenue', auth: 'admin', query: occupancyQuery, responses: { 200: 'OK' } },
  { method: 'get', path: '/admin/reports/top-movies', tag: 'Reports', summary: 'Movies ranked by revenue', auth: 'admin', query: topMoviesQuery, responses: { 200: 'OK' } },
];

type JsonSchema = { properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown };
const toSchema = (s: z.ZodType) => {
  const { $schema: _s, ...rest } = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
  return rest;
};

/** Turns an object schema into OpenAPI parameters (one per property). */
const parameters = (s: z.ZodType | undefined, where: 'path' | 'query') => {
  if (!s) return [];
  const json = toSchema(s);
  return Object.entries(json.properties ?? {}).map(([name, schema]) => ({
    name,
    in: where,
    required: where === 'path' || (json.required ?? []).includes(name),
    schema,
  }));
};

const errorRef = { $ref: '#/components/schemas/Error' };

export function buildOpenApi() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of OPS) {
    const responses = Object.fromEntries(
      Object.entries(op.responses).map(([code, description]) => [
        code,
        Number(code) >= 400 ? { description, content: { 'application/json': { schema: errorRef } } } : { description },
      ]),
    );
    if (op.auth) {
      responses[401] ??= { description: 'Missing or invalid access token', content: { 'application/json': { schema: errorRef } } };
      if (op.auth === 'admin') responses[403] ??= { description: 'Not an admin', content: { 'application/json': { schema: errorRef } } };
    }
    if (op.body || op.query || op.params) {
      responses[400] ??= { description: 'Validation error', content: { 'application/json': { schema: errorRef } } };
    }
    paths[op.path] ??= {};
    paths[op.path][op.method] = {
      tags: [op.tag],
      summary: op.summary,
      ...(op.auth && { security: [{ bearerAuth: [] }] }),
      parameters: [
        ...parameters(op.params, 'path'),
        ...parameters(op.query, 'query'),
        ...(op.idempotent
          ? [{ name: 'Idempotency-Key', in: 'header', required: false, description: 'Retry-safe key; the first response is replayed for repeats', schema: { type: 'string', maxLength: 255 } }]
          : []),
      ],
      ...(op.body && { requestBody: { required: true, content: { 'application/json': { schema: toSchema(op.body) } } } }),
      responses,
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Movie Reservation API',
      version: '1.0.0',
      description:
        'Browse movies and showtimes, hold and reserve seats, pay, cancel. Admins manage the catalogue and see reports.\n\n' +
        'Errors are always `{ "error": { "code", "message", "details"? } }`. Dates in query params are local days in Asia/Kolkata unless `tz` is given.',
    },
    servers: [{ url: '/' }],
    tags: ['System', 'Auth', 'Browse', 'Booking', 'Admin', 'Reports'].map((name) => ({ name })),
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} },
            },
          },
        },
      },
    },
    paths,
  };
}

export const openApiOperations = () => OPS.map((o) => `${o.method.toUpperCase()} ${o.path}`);
