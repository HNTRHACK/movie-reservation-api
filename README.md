# Movie Reservation API

A REST API for a movie reservation service. Users sign up, browse movies and showtimes by date, hold seats while they check out, reserve and pay for them, and cancel (with a refund). They get email confirmations and reminders. Admins manage movies, genres, halls and showtimes, and get revenue and occupancy reports.

Node.js 20+ · TypeScript (strict) · Express 5 · PostgreSQL 16 with hand-written SQL (`pg`, no ORM) · zod · JWT + rotating refresh tokens + bcrypt · pino · OpenAPI 3.1 / Swagger UI · Vitest + Supertest against a real Postgres.

The business rules (no overbooking, no overlapping showtimes, exclusive seat holds, pricing, the reservation/payment state machine, cancellation windows) are enforced **in the database** with constraints and triggers. The API checks them first only to return clearer errors.

## Quick start

Requires Docker and Node.js ≥ 20.19.

```bash
npm install
docker compose up -d      # Postgres 16 on :5432 and the API on :3000 (runs migrations on boot)
npm run migrate           # apply migrations from the host (no-op if the container already did)
npm run seed              # WIPES and reloads demo data (refuses when NODE_ENV=production)
npm test                  # 104 tests against a separate movies_test database
```

Then open **http://localhost:3000/docs** for interactive API docs (Swagger UI), or [api.http](api.http) in VS Code with the REST Client extension. It has a request for every endpoint, chained so later requests reuse earlier tokens and ids, and it can be re-run as often as you like.

No `.env` is needed for local use: the defaults match `docker-compose.yml`. See [.env.example](.env.example) for every variable.

Seeded accounts:

| Role | Email | Password |
|---|---|---|
| admin | `admin@example.com` (`ADMIN_EMAIL`) | `Admin@12345` (`ADMIN_PASSWORD`) |
| user | `asha@example.com`, `vikram@example.com`, `meera@example.com` | `Password@123` |

The seed also creates:
- 6 genres, 8 movies and 3 halls (60, 140 and 280 seats).
- Non-overlapping showtimes for today and the next 6 days.
- Sample bookings that went through the real flow: paid ones, one left unpaid, and one paid then cancelled and refunded.

Other scripts:

| Script | What it does |
|---|---|
| `npm run dev` | API with reload (`tsx watch`), using your local Postgres |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run typecheck` | Type-check `src` and `tests` |
| `npm run seed:admin` | Create or promote only the admin from `ADMIN_*` env vars. Safe in production, where `seed` refuses to run |
| `cd qa && npm test` | Independent black-box suite against a running API (see [qa/QA_REPORT.md](qa/QA_REPORT.md)) |

## How a booking works

```
POST /showtimes/:id/holds {seatIds}   -> 201 {holdId, expiresAt}      seats show "held" for 8 min
POST /reservations {holdId}           -> 201 pending_payment           seats show "taken" until paymentDueAt (10 min)
POST /reservations/:id/pay            -> 200 confirmed                  booking-confirmation email queued
                                      -> 402 failed (card declined)     seats released
DELETE /reservations/:id              -> 200 cancelled (+ refund if it was paid), cancellation email queued
```

Holding first is optional: `POST /reservations {showtimeId, seatIds}` reserves directly. Unpaid reservations expire at `paymentDueAt` and their seats free up. Two hours before the show, a reminder email is queued.

## Architecture

```
src/
  server.ts            starts the HTTP server and the background jobs, graceful shutdown
  app.ts               express app: helmet, cors, json, pino-http, /docs, routes, error handler
  config.ts            env vars parsed with zod (dev defaults; required in production)
  errors.ts            AppError + central error handler (zod / Postgres / body-parser errors -> JSON)
  openapi.ts           OpenAPI 3.1 document generated from the routes' zod schemas
  db/                  pool + withTransaction, migration runner, seed, seed-admin
  lib/                 id / pagination schemas and paginated(), time-zone and date-range helpers
  middleware/          auth (requireAuth, requireRole), idempotency (Idempotency-Key)
  services/            halls (seat grid), seats (lock + availability checks), payments, refreshTokens
  payments/            PaymentProvider interface + MockProvider
  notifications/       outbox worker, reminder scheduler, Mailer (Console / SMTP)
  jobs/                in-process scheduler: hold cleanup, unpaid-reservation expiry, outbox, reminders, ...
  routes/              auth, movies, genres, showtimes (seat map), holds, reservations (pay, cancel)
  routes/admin/        index (requireAuth + requireRole('admin')), users, halls, reservations, reports
migrations/            001_init … 007_refresh_tokens (plain SQL, applied in order)
tests/                 Vitest + Supertest suites against a real database
qa/                    independent black-box suite + load script, run against a live server
```

- **Request flow:** each handler parses its input with a zod schema (a `ZodError` becomes 400), runs SQL, and returns JSON. Express 5 passes rejected promises to the central error handler. The same zod schemas generate the OpenAPI document.
- **SQL:** all hand-written and parameterised. Reports use CTEs, `json_agg`, `FILTER` and window functions (`rank()`, `sum() OVER ()`, running totals). There is no aggregation in JS.
- **Background jobs** (`JOBS_ENABLED`, on by default) run inside the API process. Each one is safe to run on several instances at once: `FOR UPDATE SKIP LOCKED`, unique constraints, or idempotent deletes.
- **Error format:** `{ "error": { "code", "message", "details"? } }` everywhere.
- **Lists:** `{ "data": [...], "pagination": { "page", "limit", "total", "totalPages" } }` (`limit` ≤ 100).
- **JSON style:** camelCase keys, money as numbers, timestamps in ISO 8601 UTC.
- **Time zones:** times are stored as `timestamptz`. Date query params (`date`, `from`, `to`) are local days in `Asia/Kolkata` unless `?tz=<IANA zone>` is given. `from`/`to` are inclusive.

## Data model

```mermaid
erDiagram
    users ||--o{ reservations : makes
    users ||--o{ seat_holds : holds
    users ||--o{ refresh_tokens : "signs in with"
    users ||--o{ idempotency_keys : sends
    users ||--o{ notifications_outbox : receives
    movies ||--o{ movie_genres : tagged
    genres ||--o{ movie_genres : tags
    movies ||--o{ showtimes : "screened in"
    halls ||--o{ showtimes : hosts
    halls ||--o{ seats : contains
    showtimes ||--o{ seat_holds : "held for"
    seats ||--o{ seat_holds : "held as"
    showtimes ||--o{ reservations : "booked for"
    reservations ||--|{ reservation_seats : holds
    seats ||--o{ reservation_seats : "booked as"
    reservations ||--o{ payments : "paid by"
    payments ||--o| refunds : "refunded by"
    reservations ||--o{ notifications_outbox : "emails about"
    refresh_tokens |o--o| refresh_tokens : "replaced by"

    users {
        int id PK
        text name
        citext email UK
        text password_hash
        user_role role "user | admin"
        timestamptz created_at
    }
    genres {
        int id PK
        citext name UK
    }
    movie_genres {
        int movie_id PK,FK
        int genre_id PK,FK
    }
    movies {
        int id PK
        text title
        text description
        text poster_url
        int duration_minutes
        text rating
        date release_date
        timestamptz deleted_at "soft delete"
    }
    halls {
        int id PK
        citext name UK
        int total_rows
        int seats_per_row
    }
    seats {
        int id PK
        int hall_id FK
        text row_label "UK(hall_id, row_label, seat_number)"
        int seat_number
        seat_type seat_type "regular | premium | recliner"
    }
    showtimes {
        int id PK
        int movie_id FK
        int hall_id FK
        timestamptz starts_at
        timestamptz ends_at "trigger: start + duration + 15 min"
        numeric base_price
        showtime_status status "scheduled | cancelled"
    }
    seat_holds {
        int id PK
        uuid hold_id "one hold = several rows"
        int user_id FK
        int showtime_id FK
        int seat_id FK
        timestamptz held_at
        timestamptz expires_at "EXCLUDE overlapping ranges per seat"
    }
    reservations {
        int id PK
        int user_id FK
        int showtime_id FK
        reservation_status status "pending_payment | confirmed | cancelled | expired | failed"
        numeric total_amount
        timestamptz payment_due_at
        timestamptz created_at
        timestamptz cancelled_at
    }
    reservation_seats {
        int id PK
        int reservation_id FK
        int showtime_id FK "same as its reservation (composite FK)"
        int seat_id FK
        numeric price_paid "frozen at booking"
        reservation_status status
    }
    payments {
        int id PK
        int reservation_id FK "one pending or captured per reservation"
        numeric amount
        char currency
        payment_status status "pending | captured | failed"
        text provider
        text provider_ref
        timestamptz created_at
    }
    refunds {
        int id PK
        int payment_id FK,UK
        int reservation_id FK
        numeric amount
        refund_status status "pending | succeeded | failed"
        text provider_ref
    }
    idempotency_keys {
        int user_id PK,FK
        text key PK
        text request_hash
        int response_status
        jsonb response_body
    }
    notifications_outbox {
        int id PK
        notification_kind kind "UK(reservation_id, kind)"
        int reservation_id FK
        int user_id FK
        jsonb payload
        notification_status status "pending | sent | failed"
        int attempts
        timestamptz next_attempt_at
    }
    refresh_tokens {
        uuid id PK
        int user_id FK
        uuid family_id
        text token_hash UK "SHA-256, never the token"
        timestamptz expires_at
        text revoked_reason "rotated | logout | reuse"
        uuid replaced_by FK
    }
```

## How overbooking is prevented

Several layers, any one of which would stop a double booking:

1. **Row lock per showtime.** Booking (`POST /reservations`) and holding (`POST /showtimes/:id/holds`) both start with `SELECT … FROM showtimes WHERE id = $1 FOR UPDATE`, then check availability, insert and commit. Concurrent requests for one showtime run one at a time and each sees what the previous one committed. Of two racing requests exactly one wins; the other gets `409 SEATS_TAKEN` (or `SEATS_HELD`) listing the seats. Different showtimes don't block each other.
2. **Partial unique index:** `reservation_seats (showtime_id, seat_id) WHERE status IN ('confirmed', 'pending_payment')`. Even code that skipped the lock could not book a seat twice. Cancelled, expired and failed bookings drop out of the index, which frees their seats.
3. **Triggers.**
   - The `reservation_seats` insert trigger locks the showtime row too. It refuses seats outside the hall, cancelled or started showtimes, an 11th seat in one reservation, and seats under someone's active hold.
   - The same trigger sets `price_paid = base_price × multiplier` (regular 1.0, premium 1.5, recliner 2.0), so clients can't supply prices and later price changes never touch history.
   - The `seat_holds` trigger mirrors this and refuses already-booked seats.

Tests fire **20 parallel bookings for one seat** (exactly 1 × 201, 19 × 409), **20 parallel holds for one seat** (exactly one wins), and **holds racing bookings** for one seat (exactly one wins overall). The QA load script does 50-way and 100-way races against the Docker API.

## Seat holds

`POST /showtimes/:id/holds` reserves seats for `HOLD_TTL_SECONDS` (default 480) while the user checks out. Holds are exclusive through a GiST constraint on time ranges:

```sql
EXCLUDE USING gist (showtime_id WITH =, seat_id WITH =, tstzrange(held_at, expires_at) WITH &&)
```

Two holds on one seat conflict only while both are live. An expired hold doesn't overlap a new one, so **expired holds stop counting by themselves**: there is no `now()` in an index and no sweeper needed for correctness. A cleanup job deletes old rows. A held seat can only be booked by turning its hold into a reservation (`POST /reservations {holdId}`), and only by its owner. `DELETE /holds/:id` releases it early.

## Payments, refunds and idempotency

- `POST /reservations` creates a **`pending_payment`** reservation whose seats are blocked until `paymentDueAt` (`PAYMENT_TTL_SECONDS`, default 600). After that the seats free up immediately (the insert trigger expires stale unpaid rows lazily, and a sweeper job tidies up the rest).
- `POST /reservations/:id/pay` charges it through the **`PaymentProvider` interface** ([src/payments](src/payments)). The provider is called *outside* any DB transaction: record a pending payment → call the provider → record the outcome.
  - `MockProvider` declines amounts ending in `.13` (→ 402 `PAYMENT_FAILED`, reservation `failed`, seats freed) and captures everything else.
  - Razorpay or Stripe slot in by implementing `charge()` and `refund()`.
- **Never charged twice**, in three layers:
  1. A partial unique index allows one pending-or-captured payment per reservation.
  2. Our payment id is the gateway's idempotency key.
  3. The **`Idempotency-Key` header** on `POST /reservations` and `POST /reservations/:id/pay`. The first response is stored and replayed for repeats (`Idempotent-Replayed: true`). Reusing a key for a different request is 400; a concurrent duplicate is 409.
- Cancelling a paid reservation records a **refund** (mock) in the same transaction. The state machine (`pending_payment → confirmed | failed | expired | cancelled`, `confirmed → cancelled`) is enforced by a trigger.
- **Revenue reports count captured payments minus succeeded refunds.**

## Email notifications (outbox)

A trigger on `reservations` writes a row to `notifications_outbox` **in the same transaction** as the status change: a booking confirmation when payment confirms it, and a cancellation (mentioning the refund) when it's cancelled. If the transaction rolls back, no email is queued.

A worker sends pending rows through the **`Mailer` interface**:
- `ConsoleMailer` (logs the email) by default; `SmtpMailer` (nodemailer) only when `SMTP_HOST` is set.
- Rows are claimed with `FOR UPDATE SKIP LOCKED`, so parallel workers never send the same one.
- Failures retry with exponential backoff (30 s, 60 s, 120 s, 240 s) and are marked `failed` after 5 attempts.
- A scheduled job queues a **reminder 2 hours before the show**. `UNIQUE (reservation_id, kind)` makes it impossible to queue twice.

Delivery is at-least-once.

## How overlapping showtimes are prevented

```sql
ALTER TABLE showtimes ADD CONSTRAINT showtimes_no_overlap
  EXCLUDE USING gist (hall_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
  WHERE (status <> 'cancelled');
```

- `ends_at` is always computed by a trigger as `starts_at + duration + 15 minutes` (cleaning buffer); a client-supplied value is ignored.
- Ranges are half-open, so back-to-back shows are fine. A violation becomes `409 SHOWTIME_OVERLAP`, and the response lists the clashing showtimes.
- Changing a movie's duration recomputes its future showtimes and is rejected if that would create an overlap.

## Auth

- `POST /auth/login` (and signup) return a **15-minute access JWT** plus an opaque **refresh token**. Only the token's SHA-256 hash is stored.
- `POST /auth/refresh` **rotates** it: the old one stops working. **Replaying a rotated token revokes the whole login (token family)**, because it means the token leaked.
- `POST /auth/logout` revokes a refresh token.
- `requireAuth` reloads the user on each request, so role changes and deleted accounts apply immediately.
- Signup, login and refresh are rate-limited per IP.

## Other database-enforced rules

| Rule | Enforcement |
|---|---|
| No booking/holding a started or cancelled showtime | `reservation_seats` / `seat_holds` insert triggers |
| No cancelling after start; only allowed status transitions | `reservations` update trigger |
| Payments only for `pending_payment` reservations | `payments` insert trigger |
| Movie with future bookings (paid or unpaid) can't be deleted | `movies` trigger (API returns 409 with the blocking showtime ids) |
| Showtime with bookings can't be cancelled or moved to another hall/movie | `showtimes` trigger |
| A reservation's seats belong to its showtime | composite FK `(reservation_id, showtime_id)` |

Trigger errors use custom SQLSTATEs (`MR400`, `MR409`) that the error handler maps to HTTP 400 and 409.

## Endpoints

Full request schemas are in Swagger UI at `/docs` (spec: `/docs/openapi.json`). Auth: — public, 🔑 logged in, 🛡️ admin. Every list endpoint accepts `page` (default 1) and `limit` (default 20, max 100).

### Auth & users

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/health` | — | Liveness + DB check (503 if the DB is down) |
| GET | `/docs` | — | Swagger UI (`/docs/openapi.json` for the raw spec) |
| POST | `/auth/signup` | — | `{name, email, password}` → 201 `{user, token, refreshToken}`. 409 `EMAIL_TAKEN` |
| POST | `/auth/login` | — | `{email, password}` → `{token, refreshToken, user}`. 401 `INVALID_CREDENTIALS` |
| POST | `/auth/refresh` | — | `{refreshToken}` → new `{token, refreshToken}`. 401 `INVALID_REFRESH_TOKEN` / `REFRESH_TOKEN_REUSED` |
| POST | `/auth/logout` | — | `{refreshToken}` → 204 |
| GET | `/auth/me` | 🔑 | Current user |
| PATCH | `/admin/users/:id/role` | 🛡️ | `{role}`. 400 `CANNOT_DEMOTE_SELF` |

### Browsing & booking

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/movies?genre=&search=` | — | Active movies with genres. `genre` = name or id; `search` = title substring |
| GET | `/movies/:id` | — | One active movie |
| GET | `/genres` | — | All genres (default `limit` 100) |
| GET | `/showtimes?date=&movieId=&tz=` | — | Movies with their showtimes on a local date (default today), grouped by movie, with `availableSeats` |
| GET | `/showtimes/:id/seats` | — | Seat map: every seat with `type`, `price`, `status` (`available` \| `taken` \| `held`) |
| POST | `/showtimes/:id/holds` | 🔑 | `{seatIds}` (1–10) → 201 `{holdId, expiresAt}`. 409 `SEATS_TAKEN` / `SEATS_HELD` |
| DELETE | `/holds/:id` | 🔑 | Release your hold → 204 |
| POST | `/reservations` | 🔑 | `{showtimeId, seatIds}` or `{holdId}` → 201 `pending_payment`. 409 `SEATS_TAKEN`, `SEATS_HELD`, `HOLD_EXPIRED`, `SHOWTIME_STARTED`. Supports `Idempotency-Key` |
| POST | `/reservations/:id/pay` | 🔑 | `{paymentMethodToken?}` → 200 `confirmed`; 402 `PAYMENT_FAILED`; 409 `ALREADY_PAID` / `RESERVATION_EXPIRED`. Supports `Idempotency-Key` |
| GET | `/reservations/me?scope=` | 🔑 | `upcoming` \| `past` \| `all` (default) |
| GET | `/reservations/:id` | 🔑 | One of your reservations, with payment and refund |
| DELETE | `/reservations/:id` | 🔑 | Cancel before the show → 200; refunds if paid. 403 if not yours, 409 if started |

### Admin catalogue

| Method | Path | Description |
|---|---|---|
| GET / POST | `/admin/movies` | List (incl. soft-deleted) / create `{title, durationMinutes, description?, posterUrl?, rating?, releaseDate?, genreIds?}` |
| GET / PATCH / DELETE | `/admin/movies/:id` | Read / partial update / soft delete (cancels future showtimes; 409 `MOVIE_HAS_RESERVATIONS`) |
| POST | `/admin/genres` | `{name}` → 201 |
| PATCH / DELETE | `/admin/genres/:id` | Rename / delete |
| GET / POST | `/admin/halls` | List with capacity / create `{name, totalRows ≤ 26, seatsPerRow ≤ 50, premiumRows?, reclinerRows?}` (seats generated) |
| GET / PATCH / DELETE | `/admin/halls/:id` | Hall with seats / rename / delete (409 `IN_USE`) |
| PATCH | `/admin/halls/:id/seats/:seatId` | `{type}`: change a seat's type |
| GET / POST | `/admin/showtimes` | List (`from`, `to`, `movieId`, `hallId`, `status`, `tz`) / create `{movieId, hallId, startsAt, basePrice}` (409 `SHOWTIME_OVERLAP`) |
| GET / PATCH / DELETE | `/admin/showtimes/:id` | Read / update / cancel (409 `SHOWTIME_HAS_RESERVATIONS`) |

### Admin reservations & reports

Reports filter by the showtime's local start date (`from`/`to` inclusive, optional) and do all aggregation in SQL.

| Method | Path | Description |
|---|---|---|
| GET | `/admin/reservations?showtimeId=&movieId=&userId=&from=&to=&status=&tz=` | All reservations with user, showtime, seats, payment, refund |
| GET | `/admin/reports/revenue?from=&to=&groupBy=day\|movie\|hall` | `totals {tickets, reservations, grossRevenue, refunds, revenue}`. Each row also has `rank`, `sharePct`, `cumulativeRevenue` |
| GET | `/admin/reports/occupancy?from=&to=` | Per showtime: `capacity`, `seatsSold`, `occupancyPct`, `revenue` (paginated), plus a `summary` |
| GET | `/admin/reports/top-movies?from=&to=&limit=` | Movies ranked by net revenue, with tickets, showtimes, occupancy and revenue share |

### Status codes

`400` validation / bad input · `401` not authenticated · `402` payment declined · `403` not allowed · `404` not found · `409` conflict (seat taken/held, overlap, started showtime, in use, already paid, idempotency key in progress) · `413` body too large · `429` rate limited · `502` payment provider unreachable · `503` database down.

## Tests and CI

`npm test` needs the compose Postgres running. It creates `movies_test` if missing, drops and recreates its schema, applies the migrations, and runs the suites one file at a time:

| File | Covers |
|---|---|
| `schema.test.ts` | Core rules straight against SQL, without the API |
| `auth.test.ts`, `refresh.test.ts`, `ratelimit.test.ts` | Signup/login, roles, promotion; 15-min access tokens, rotation, family revocation on reuse, logout, parallel refresh; 429 |
| `catalog.test.ts`, `showtimes.test.ts` | Genres, movies, halls; overlap rule (same hall rejected, other hall allowed, cleaning buffer), by-date listing across time zones |
| `reservations.test.ts` | Seat map, pricing, **20-way booking race**, validation, past showtime, cancel someone else's (403) or past (409), freed seats |
| `holds.test.ts` | Holds, **20-way hold race**, holds vs bookings race, convert/release/expiry, cleanup, DB-level guards |
| `payments.test.ts` | Pay / decline / deadline / stuck provider, refunds, `Idempotency-Key` replay and races (a counting provider proves one charge), DB guards |
| `notifications.test.ts` | Same-transaction outbox, rollback, worker, `SKIP LOCKED`, backoff → failed after 5, reminders never twice, SMTP against an in-process server |
| `reports.test.ts` | Revenue / occupancy / top movies against hand-computed numbers; revenue equals captured payments minus refunds |
| `openapi.test.ts` | The spec validates as OpenAPI 3.1, and every route in `src/routes` is documented (and vice versa) |
| `hardening.test.ts`, `health.test.ts` | Malformed/oversized bodies, no 500s on garbage input, headers, duration re-sync, `seed:admin` |

[.github/workflows/ci.yml](.github/workflows/ci.yml) runs on Node 20 and 22 with a Postgres 16 service. It does a typecheck, build, migrate, seed and the main suite, then starts the built API and runs the black-box `qa/` suite against it.

See [DECISIONS.md](DECISIONS.md) for every assumption and trade-off, and [PROGRESS.md](PROGRESS.md) for the build log.
