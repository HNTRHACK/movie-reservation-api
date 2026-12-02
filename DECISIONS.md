# Decisions & assumptions

Choices made while building this unattended, with the reason for each. Grouped by area.

## Environment & tooling
- **Plain numbered `.sql` migrations + a ~40-line runner** (`src/db/migrate.ts`) instead of node-pg-migrate. Hand-written SQL is the point of the project, and the schema needs extensions, an EXCLUDE constraint and PL/pgSQL triggers, which are clearer as raw SQL. The runner records applied files in `schema_migrations`, runs each file in a transaction and holds an advisory lock so two runners can't race.
- **Works from a clean checkout without a `.env`.** `src/config.ts` has development defaults matching `docker-compose.yml` (DB `movie:movie@localhost:5432/movies`). `.env` is loaded if present (`process.loadEnvFile`, Node ≥ 20.12, so no `dotenv` dependency). In `NODE_ENV=production`, `JWT_SECRET`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` have no defaults and must be set.
- **Express 5**, so rejected promises in async handlers reach the error handler without a wrapper. Request input is parsed with zod inside each handler (Express 5 makes `req.query` read-only, so a "replace req.query" validation middleware doesn't fit).
- **Integer identity primary keys** (not UUIDs): smaller, simpler, and `pg` returns them as JS numbers.
- **NUMERIC and BIGINT are parsed to JS numbers** (`pg.types.setTypeParser`) so JSON has `250` not `"250.00"`. Amounts are at most `numeric(10,2)`, well within double precision. All money arithmetic happens in SQL.
- **DB sessions run with `TimeZone=UTC`** so timestamps serialised inside `json_agg` (nested JSON) are UTC like the top-level ones.
- **Tests use a separate database** (`movies_test`, on the same Postgres server). `tests/globalSetup.ts` creates it if missing, drops and recreates the `public` schema, and runs migrations. Test files run one at a time (`fileParallelism: false`) and each creates its own uniquely named rows, so no truncation between tests.
- **The `qa/` folder is not mine.** A separate black-box QA suite appeared there during the night. I did not edit it. I excluded it from `vitest` (`include: ['tests/**/*.test.ts']`) and from the Docker build context. Its notes expect 400/409 (not 422) for rejected bookings, which also seemed the more conventional choice, so I aligned with that (see below).

## Database rules
All seven business rules are enforced in the database (constraints or triggers), with the app pre-checking to give friendlier errors.
- Triggers raise **custom SQLSTATEs**: `MR400` → HTTP 400, `MR409` → HTTP 409. The central error handler maps those plus `23505` (unique) → 409, `23P01` (exclusion) → 409, `23503` (FK) → 409 when deleting something still referenced, else 400.
- **`ends_at` is always computed by a trigger** (`starts_at + duration + 15 min`). Any client-supplied value is overwritten, so it cannot be wrong.
- **`price_paid` is always computed by a trigger** on insert into `reservation_seats` (`base_price × seat_multiplier(seat_type)`, rounded to 2 dp). The multiplier lives in one SQL function `seat_multiplier()`.
- **Rule 3 (started showtimes)**, **rule 6 (seat in hall, ≤ 10 seats)**: `reservation_seats` BEFORE INSERT trigger. Duplicates: `UNIQUE (reservation_id, seat_id)`. `reservation_seats.showtime_id` must match its reservation through a composite FK `(reservation_id, showtime_id) → reservations(id, showtime_id)`.
- **Rule 4 (cancel)**: a trigger refuses `confirmed → cancelled` once the showtime has started, refuses `cancelled → confirmed`, sets `cancelled_at`, and cascades the cancellation to the reservation's seats, which frees them because the no-double-booking index is partial on `status = 'confirmed'`. *Ownership* ("only your own") can't be known by the database (it doesn't know the caller), so it is checked in the API.
- **Rule 7 (movie delete)**: a trigger refuses setting `movies.deleted_at` while a future showtime of the movie has confirmed seats.
- A showtime with confirmed seats cannot be cancelled, moved to another hall or switched to another movie (trigger). Changing its start time *is* allowed (admins may need to reschedule; the overlap constraint still applies).
- Halls are limited to 26 rows (labelled A–Z) and 50 seats per row. Seat types are assigned by row: the back `reclinerRows` rows are recliners and the `premiumRows` rows in front of them are premium.

## HTTP status codes
- 400: validation errors, a seat not in the showtime's hall, duplicate seat ids, more than 10 seats, an admin demoting themselves.
- 401: missing/invalid/expired token, bad credentials (same response for unknown email and wrong password; a dummy bcrypt compare equalises timing).
- 403: authenticated but not an admin; cancelling someone else's reservation.
- 409: seat already taken (lists the taken seats), overlapping showtime, showtime already started or cancelled, deleting something that is in use, duplicate email/name.

## Auth
- The JWT carries only `sub` (user id) and `role`; **`requireAuth` reloads the user from the database on each request** so promotions/demotions and deleted users take effect immediately, not at token expiry. One indexed lookup per request.
- Passwords: 8–72 characters (bcrypt ignores bytes after 72). Emails are lower-cased and stored as `citext`.
- Rate limit: signup and login share a per-IP limit, default 100 requests per 15 minutes (`AUTH_RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_WINDOW_MS`). 100 rather than something tighter so the QA suite and demos don't trip it; tighten in production. `/auth/me` is not limited.

## Seed
- `npm run seed` **wipes all application data** and recreates it, so it is repeatable and its "next 7 days" of showtimes are always fresh. It refuses to run when `NODE_ENV=production`.
- Movie titles and descriptions are invented. Regular users share the password `Password@123`.

## API shape
- **camelCase JSON everywhere** (`durationMinutes`, `startsAt`, `pricePaid`). The spec's own request shapes (`showtimeId`, `seatIds`, `movieId`) are camelCase, so responses match. Columns are aliased in SQL; there is no JS key conversion.
- Single resources are wrapped (`{ "movie": {...} }`). Lists are `{ data, pagination: { page, limit, total, totalPages } }` (default limit 20, max 100). `total` comes from a separate `count(*)` over the same query, so it is right even on an out-of-range page.
- Updates use **PATCH only** (partial). There is no PUT.
- Timestamps are ISO 8601 UTC. Top-level ones look like `2026-12-02T04:30:00.000Z` and ones inside nested `json_agg` objects look like `2026-12-02T04:30:00+00:00`. Same instant and both valid ISO 8601; I accepted the cosmetic difference rather than post-process JSON.
- Empty query values (`?movieId=`) are a 400, not "absent". Strict and predictable.
- Read access to genres for admins is the public `GET /genres`; there is no separate admin list.

## Catalogue
- `GET /movies?genre=` accepts a genre **name (case-insensitive) or numeric id**. `search` is a case-insensitive title substring, with `%`/`_` escaped so they match literally.
- Movie `rating` is a free-text content certificate (`U`, `UA`, `A`, `PG-13`, ...), at most 10 characters, not a review score.
- **Soft-deleting a movie also cancels its future showtimes** (which by rule 7 have no confirmed seats), so they disappear from listings and free their hall slots. Past showtimes and reservations stay for history and reports.
- **Changing a movie's duration** recomputes `ends_at` for its future, scheduled showtimes (trigger in migration 002). If the longer runtime would collide with the next show in a hall, the update is rejected with 409. Started/past showtimes are left as they were.
- **Hall layout is fixed after creation.** Only the name, and individual seat types (`PATCH /admin/halls/:id/seats/:seatId`), can change. Seats may already be referenced by bookings, and re-shaping a grid under live bookings has no safe meaning. Deleting a hall that any showtime used is a 409 (FK).
- Found and fixed during hardening: zod 4 applies `.default()` even inside `.partial()`, so the PATCH schema at first silently reset `genreIds` and `description` when they were omitted. The update schema is now built from default-free fields, and `hardening.test.ts` covers it.

## Showtimes
- New showtimes must start in the future. `startsAt` must be ISO 8601 **with an offset** (`2027-01-15T18:30:00+05:30` or `...Z`), so there is no ambiguity about which zone was meant.
- **`DELETE /admin/showtimes/:id` cancels** (`status = 'cancelled'`) instead of removing the row. History is kept and the hall slot is freed (the EXCLUDE constraint ignores cancelled rows). It is blocked with 409 while confirmed seats exist. Cancelled showtimes vanish from public listings, and their seat map is 404.
- A showtime's start time and base price may change after seats are sold (rescheduling and repricing are normal operations; `price_paid` is frozen). Its hall and movie may not (database trigger).
- `GET /showtimes?date=` defaults to today in the given tz. It includes showtimes of that day that already started, with `bookable: false`, so the day's schedule is complete. Pagination is over movies; each movie lists all its showtimes for the day, ordered by its first showtime.
- The seat map (`/showtimes/:id/seats`) is not paginated: it is one resource (one hall's seats), at most 26 × 50 = 1300 seats.

## Reservations
- `POST /reservations` re-validates everything in the transaction after taking the showtime lock, so the checks see committed state.
- Cancelling returns **200 with the cancelled reservation** (not 204), so clients see `cancelledAt` and the freed seats.
- Cancelling someone else's reservation is **403** (not 404). Ids are not secret here, and 403 says what went wrong. Admins have no cancel-anyone override, because the rule says users cancel only their own and no admin override was asked for.
- `GET /reservations/me` defaults to `scope=all` and includes cancelled reservations (with their status), since it is the user's history. `upcoming` is ordered soonest first, `past`/`all` latest first.

## Reports
- **All reports and the admin reservations filter use the showtime's start time (screening date)**, not the booking time, for `from`/`to`. That is how box office is usually reported, and it makes "revenue for Dec 5" mean shows on Dec 5.
- Revenue counts **confirmed seats at `price_paid`**, so cancelled bookings never count and later price changes never rewrite history. Soft-deleted movies still appear in reports.
- Revenue and top-movies are not paginated: they are aggregates (bounded by the date range and number of movies; top-movies takes `limit`). Occupancy is per showtime and can be long, so it is paginated, with a range-wide `summary` computed in SQL.
- Occupancy and top-movies exclude cancelled showtimes (they could never have sold seats).
- `rank()` is used for ranking, so equal revenue shares a rank.

## Hardening
- `TRUST_PROXY` defaults to 0. Trusting `X-Forwarded-For` without a real proxy would let clients spoof their IP and dodge the auth rate limit.
- Each DB session has `statement_timeout` (default 15 s), so a request can't wait on a lock forever.
- Body-parser errors keep their own status (413 too large) in the standard error shape; malformed JSON is 400.
- `GET /health` returns 503 when the database is unreachable.
- `npm run seed:admin` creates/promotes only the admin from env vars, so a production deployment (where `seed` refuses to run) can get its first admin. It resets that account's password to `ADMIN_PASSWORD`, because the env vars are meant to be the source of truth.

## Tooling versions
- `npm install` resolved the latest majors: TypeScript 7, Vitest 5, Express 5, zod 4, pino 10. All work; nothing was pinned back.

## The parallel QA suite (`qa/`)
- I ran a copy of it from my scratchpad (not editing `qa/`) to get an independent signal. As written it cannot reach any server: Vitest sets `process.env.BASE_URL = '/'` (a Vite built-in), which overrides the suite's own `BASE_URL`, so every request URL is invalid. With the variable renamed in my copy, auth, roles and both validation suites passed. The remaining failures came from field names guessed before these docs existed (`rows` vs `totalRows`, `genreId` vs `genre`, a flat showtime list vs the spec's grouped-by-movie shape), not from API bugs. Its notes say it will align with `api.http`; renaming its env var (e.g. `API_BASE_URL`) would fix the URL problem.

# Second night (phases 10–15)

## Phase 10: QA suite
- I **didn't change the API to fit the QA suite's guesses** (e.g. accepting `rows` as an alias for `totalRows`, a `startTime` alias, or a flat `/showtimes` list). The spec defines those shapes, and aliases would be two names for one thing forever. The tests were fixed instead. Every case is listed in `qa/QA_REPORT.md`.
- I did not add `POST /admin/halls/:id/seats` (bulk seat creation with custom types). The spec says creating a hall generates its seats, and seat types are fixed to regular/premium/recliner.
- The QA report tests now scope revenue/occupancy to their own movie and screening date, instead of making the QA run serial. That keeps them correct even if other files (or real traffic) book at the same time.
- Tests that passed vacuously (`if (found) expect(...)`, "skip if the API refused to create a past showtime") were made strict. The started-showtime booking rule can't be set up black-box (the API refuses past showtimes), so the QA test now asserts that refusal, and the main suite keeps covering the booking rule via direct DB setup.
- `docker-compose.yml` now passes `AUTH_RATE_LIMIT_MAX` through to the API container (default still 100) so the load script (100 signups) can run against Docker.

## Phase 11: Seat holds
- **Exclusivity uses an EXCLUDE constraint on time ranges, not a partial unique index.** A unique index can't say "where expires_at > now()" (`now()` isn't immutable). With `EXCLUDE (showtime_id =, seat_id =, tstzrange(held_at, expires_at) &&)`, two holds conflict only if their live windows overlap. A hold that has expired doesn't overlap a new one starting after it. So "expired holds stop counting automatically" holds even in the constraint, and every read query also filters `expires_at > now()` (through the `blocked_seats` view).
- **One row per held seat, grouped by a `hold_id` uuid** (instead of a holds table plus a hold_seats table), because the constraint needs seat and time window on the same row. The uuid is what clients see as `holdId`; it isn't guessable, unlike sequential ids.
- **Holds and bookings are serialised per showtime in the database**: the triggers on both `seat_holds` and `reservation_seats` lock the showtime row (`FOR UPDATE`) before checking the other table, so even code that bypasses the API can't hold a booked seat or book a held seat in a race. The API takes the same lock first, so the trigger's lock is a no-op there.
- **A held seat can only be booked through its hold**, even by the person holding it (booking it directly with `seatIds` is 409 `SEATS_HELD`). It is one simple rule, and it avoids leaving a dangling hold on a seat that is already booked.
- Converting a hold deletes its rows and books the seats in the same transaction, under the showtime lock. A hold can be used once. Someone else's hold → 403, an expired hold → 409 `HOLD_EXPIRED`, an unknown hold → 404.
- Releasing (`DELETE /holds/:id`) deletes the rows (204), only for the owner.
- `GET /showtimes` `availableSeats` and the seat map now subtract held seats as well as booked ones; the seat map status is `available | taken | held`. The admin `seatsSold` and all reports still count only bookings.
- A hold can contain at most 10 seats (zod, and the trigger). There is no limit on how many holds one user may have; an abuse limit could come later.
- **Background jobs run in the API process** (`src/jobs`, `setInterval`, never overlapping themselves, timers `unref`'d). `JOBS_ENABLED` defaults to on, and to off under `NODE_ENV=test` where tests call the job functions directly. Cleanup is only housekeeping (correctness never depends on it), so running it in several API instances at once is harmless.
- `HOLD_TTL_SECONDS` defaults to 480 (8 minutes), bounded to 10..3600.

## Phase 12: Payments
- **Two-step checkout.** `POST /reservations` creates a `pending_payment` reservation with a `payment_due_at` deadline (`PAYMENT_TTL_SECONDS`, default 600). `POST /reservations/:id/pay` charges it. The spec names "the payment endpoint" separately from `POST /reservations`, which implies this split, and it lets the client show the total before paying. Responses: 200 with the confirmed reservation; **402 `PAYMENT_FAILED`** when declined (the reservation becomes `failed` and its seats are freed; book again to retry); 409 for already paid / not payable / expired; 502 when the provider doesn't answer.
- **The provider is never called inside a DB transaction.** Step 1 records a `pending` payment and commits. Step 2 calls the provider. Step 3 records the outcome and moves the reservation to `confirmed` or `failed`. Holding row locks across a network call would stall every other booking for that reservation's rows.
- **Never charged twice: layered.**
  1. DB: partial unique index `payments_one_active_per_reservation` (one `pending` or `captured` payment per reservation), plus a trigger allowing payments only for `pending_payment` reservations. Parallel pays with different keys get one 200 and the rest 409.
  2. Gateway: our payment id is passed as the provider's idempotency key.
  3. HTTP: `Idempotency-Key` replays the stored response.
- **Unknown provider outcome** (exception/timeout): the payment stays `pending`, so the seats stay blocked and cancelling is refused (409 `PAYMENT_IN_PROGRESS`), because money may have moved. The sweeper marks such payments `failed` after 5 minutes (`PENDING_PAYMENT_TIMEOUT_SECONDS`), and the reservation then expires. *Shortcut:* there is no reconciliation with the gateway (a real provider needs a webhook or status poll); marked with a `shortcut:` comment.
- **Unpaid seats free up exactly at the deadline**, without waiting for the sweeper. `blocked_seats` ignores pending reservations past `payment_due_at`, and the `reservation_seats` insert trigger expires stale pending reservations of that showtime first, so the widened unique index doesn't reject the new booking. The sweeper (`expireUnpaidReservations`, every `CLEANUP_INTERVAL_SECONDS`) makes the stored `status` truthful for everything else.
- **Rule 1's index is widened** to `WHERE status IN ('confirmed','pending_payment')`. The spec's literal predicate was `status = 'confirmed'`, but it also says seats in a pending_payment reservation are blocked, and only one index covering both states prevents "one pending + one confirmed" on the same seat. It still enforces everything the original did.
- **Reservation state machine in a trigger**: `pending_payment → confirmed | failed | expired | cancelled`, `confirmed → cancelled`; everything else is refused (409). Seat rows follow every status change via `reservations_after_status`.
- **The DB default status stays `confirmed`** for rows inserted directly in SQL (seed, fixtures, a box-office import), since those have no online payment to wait for. The API always inserts `pending_payment` explicitly.
- **Rule 7 and the showtime-cancel guard now also count unpaid (pending) bookings**, since those can still become confirmed.
- **Refunds:** cancelling a paid reservation records a `refunds` row (`pending`) in the cancellation transaction, then calls the provider and records `succeeded`/`failed`. A failed refund doesn't undo the cancellation; it stays visible for manual follow-up. Full refunds only (the spec has no partial cancellation). One refund per payment (UNIQUE).
- **Revenue = captured payments − succeeded refunds**, grouped by the showtime's screening date as before. The revenue report now also returns `grossRevenue` and `refunds` per group and in `totals`. "Tickets" and occupancy `seatsSold` count confirmed seats; unpaid, failed and expired bookings count nowhere.
- **Mock provider:** declines when the amount's paise are `13` (e.g. 100.13), otherwise captures; refunds always succeed. `setPaymentProvider()` lets tests inject a counting or failing provider. Adding Razorpay/Stripe means implementing `PaymentProvider` (`charge`, `refund`) and registering it under a `PAYMENT_PROVIDER` name; `paymentMethodToken` in the pay body carries the gateway client-SDK token.
- **Idempotency-Key** (optional header on `POST /reservations` and `POST /reservations/:id/pay`):
  - Keys are scoped per user. The response (status + body) is stored *before* it is sent and replayed with `Idempotent-Replayed: true`.
  - Reusing a key for a different body/path → 400 `IDEMPOTENCY_KEY_REUSED`. A concurrent duplicate → 409 `IDEMPOTENCY_IN_PROGRESS`.
  - 5xx responses aren't stored, so the client can retry. A key left `in_progress` for 60 s (server died mid-request) can be taken over; the DB constraints above still prevent a double charge or booking in that case.
  - Keys are deleted after `IDEMPOTENCY_TTL_HOURS` (24).
  - 4xx results are stored and replayed like successes (Stripe's semantics: same key, same answer).
- `GET /reservations/:id` was added (own reservation) so a client can poll status/payment after paying.

## Phase 13: Email notifications (outbox)
- **The outbox row is written by a database trigger** on `reservations` status changes (→ `confirmed`: booking confirmation; → `cancelled`: cancellation), not by route code. So it always commits or rolls back with the status change, whatever code path makes it (pay endpoint, cancel endpoint, admin SQL). The spec says "SAME transaction as the booking or cancellation". With payments, the booking is *confirmed* when payment is captured, so the confirmation email is queued then, not when the unpaid reservation is created (an unpaid booking that expires never sends a "confirmed" email).
- **Payload snapshot**: the trigger stores movie, time, hall, seats, total and refund at queue time, so the email describes the booking as it was. The worker only renders text from it (`src/notifications/index.ts`). Times are shown in `DEFAULT_TZ`.
- **"Never twice"**: `UNIQUE (reservation_id, kind)` on the outbox. The reminder job's `ON CONFLICT DO NOTHING` makes repeated or parallel runs no-ops. Delivery itself is **at-least-once**: if the process dies after the SMTP server accepted a message but before the row is marked sent, it is sent again. True exactly-once delivery to email isn't possible; this is the standard outbox trade-off.
- **Worker**: one short transaction per email, `SELECT … FOR UPDATE SKIP LOCKED LIMIT 1`, send, mark. Safe with several API instances, and a crash mid-send just leaves the row pending for retry. Holding a row lock during an SMTP call is acceptable here: it's a background worker, and nobody else needs those rows.
- **Retries**: backoff 30 s × 2^(attempt−1) (30, 60, 120, 240 s). After the 5th failed attempt the row is `failed` with `last_error` kept.
- **Reminders**: queued every minute for confirmed bookings whose show starts within `REMINDER_LEAD_MINUTES` (120). Bookings made *inside* that window are skipped, since they just got a confirmation. Cancelled/unpaid bookings never get one.
- **Mailer**: `ConsoleMailer` (logs the email) by default. `SmtpMailer` (nodemailer) only when `SMTP_HOST` is set (`SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM`). Added `nodemailer` rather than hand-writing an SMTP client. Plain-text emails only; no HTML templates.
- `npm run seed` deletes the outbox rows its demo bookings generate, so a fresh demo doesn't "send" emails about made-up historical bookings.

## Phase 14: API docs + auth hardening
- **OpenAPI from zod with no extra converter library**: zod 4 ships `z.toJSONSchema`, and OpenAPI 3.1 uses JSON Schema 2020-12 natively, so the request schemas convert directly (`io: 'input'`, so defaults and coercions describe what clients send). `src/openapi.ts` holds one table of operations (method, path, summary, auth, and the *same* zod objects the handlers parse with). To allow that, schemas that were inline in handlers became named exports; behaviour didn't change.
- **Drift protection** instead of a route-registration DSL: `tests/openapi.test.ts` derives the real route list from source (`xRouter.get('…')` calls plus `.use('/prefix', xRouter)` mounts) and fails if any route is undocumented or any documented route doesn't exist. Changing every route to register through a wrapper would have touched every handler for the same guarantee.
- Responses are documented by status code and description, plus a shared `Error` schema, but **response bodies have no schemas**. Handlers build responses in SQL; adding zod response schemas for every endpoint would be a large parallel definition with its own drift risk. `api.http` and the README show response shapes.
- Swagger UI is served by `swagger-ui-express` at `/docs` (spec at `/docs/openapi.json`). It works under helmet's default CSP because it only loads same-origin script files. `@apidevtools/swagger-parser` is a dev dependency used only to validate the spec in tests.
- **Refresh tokens**:
  - The access JWT now lasts **15 minutes** (`JWT_EXPIRES_IN`). Login and signup also return `refreshToken`, an opaque 256-bit random string (not a JWT). Only its SHA-256 hash is stored, so a DB leak doesn't yield usable tokens. A plain fast hash is enough here (unlike passwords) because the token is high-entropy.
  - `POST /auth/refresh` **rotates** the token: the old row becomes `rotated` and points to its replacement. The row is locked, so concurrent refreshes of one token yield exactly one winner. **Reuse of a rotated token revokes the whole family** (every token descended from that login), the standard OAuth 2.0 BCP behaviour. The family revocation is committed even though the request returns 401.
  - Each login starts a separate family, so another device's session survives a revoke.
  - This is strict on purpose: a client that retries a refresh after a lost response will be signed out. A grace window would weaken reuse detection; not added.
  - `POST /auth/logout { refreshToken }` revokes that token and needs no access token (it may have expired); it is idempotent (204 even for unknown tokens, so it doesn't reveal which tokens exist).
  - Refresh tokens last `REFRESH_TOKEN_TTL_DAYS` (30); expired ones are deleted by a cleanup job. `/auth/refresh` shares the auth rate limit.
  - Access tokens aren't revocable before their 15 minutes, but `requireAuth` already reloads the user on every request, so deleted users and role changes apply immediately.

## Phase 15: CI + polish
- **CI** runs a matrix on **Node 20 and 22** (`package.json` engines: `>=20.19`, raised from `>=20.12` because Vite 7, used by Vitest, needs 20.19). It uses a `postgres:16` service: `npm ci` → typecheck → build → migrate → seed → test. It then starts the built API (higher auth rate limit, jobs off) and runs the `qa/` black-box suite against it. The workflow passes `actionlint` (run via its Docker image). I can't run GitHub Actions from here, so I ran the same steps on Node 20.20 in a `node:20` container against the compose database: typecheck, build and 104/104 tests.
- **Test-tool versions:** `npm install` had picked Vitest 5 and swagger-parser 13, which require Node ≥ 22. That would have broken `npm test` on Node 20, which the spec allows. Vitest 3 supports Node 20 but has published critical advisories (dev-only). **Settled on Vitest 4.1.12** (patched, Node 20 supported) and swagger-parser 10.1 (OpenAPI 3.1 support, Node 20). `npm audit` reports 0 vulnerabilities for the project and for `qa/`. Production dependencies were already clean.
- **Mermaid ER diagram** now covers all 15 tables. I verified it by extracting it from the README and rendering it with mermaid-cli (Docker image `minlag/mermaid-cli`, so nothing is added to the project): it rendered with no parse errors, all 15 tables present, and I checked the PNG visually.
- **api.http**:
  - Rewritten so it can be re-run any time: `{{$guid}}` for emails, names and idempotency keys, and `{{$datetime …}}` for dates (tomorrow's showtimes, a showtime 30 days out, report ranges) instead of hard-coded values that go stale.
  - Requests that deliberately show an error carry a `# expect: NNN` comment, which REST Client ignores.
  - New endpoints are covered (refresh/reuse/logout, holds, pay + idempotent replay, `GET /reservations/:id`, docs).
  - I ran all **51 requests against the live Docker API with a small runner for this REST Client subset, twice in a row: 51/51 as expected both times.** The runner lives in the session scratchpad, not the project. While running them I fixed the file's stale hard-coded values; no API bugs turned up.
- `.env.example` documents all 34 config keys (cross-checked against `src/config.ts` by script). The suite also passes with a `.env` copied from it.
