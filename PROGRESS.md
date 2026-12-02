# Progress

## Final status (end of night 2): ✅ all 15 phases complete

**Final clean-copy run:** fresh copy (no `node_modules`, `dist` or `.env`; `npm ci` from the lockfile) and a fresh Postgres volume:

```
docker compose up -d && npm run migrate && npm run seed && npm test
  -> Test Files 14 passed (14)
  -> Tests      104 passed (104)
npm run build       -> exit 0, 0 TypeScript errors
npm run typecheck   -> exit 0
curl /health        -> {"status":"ok","db":"ok"}       curl /docs -> 200
qa/ black-box suite against that stack  -> 11 files, 26/26 passed (qa typecheck clean)
api.http, all 51 requests against that stack -> 51/51 as expected
API log during all of the above -> 0 error-level entries, 0 HTTP 5xx; the outbox worker sent 11 emails
```

The main suite also passes on **Node 20.20** (ran in a `node:20` container: typecheck, build, 104/104). `npm audit`: 0 vulnerabilities (project and `qa/`).

Afterwards I restored this folder's own Docker stack: it is running, migrated (001–007) and seeded.

| Phase | Status | Tests after phase |
|---|---|---|
| 1. Scaffold, docker-compose, config, DB, migration runner, health check | ✅ Done | 2/2 |
| 2. Schema migrations with DB-level rules, seed script | ✅ Done | 7/7 |
| 3. Auth, roles, admin promotion | ✅ Done | 14/14 |
| 4. Movies, genres, halls, seats | ✅ Done | 23/23 |
| 5. Showtimes, overlap prevention, by-date listing | ✅ Done | 31/31 |
| 6. Reservations (seat map, reserve, list, cancel) | ✅ Done | 43/43 |
| 7. Admin reservations and reports | ✅ Done | 51/51 |
| 8. Tests and hardening | ✅ Done | 58/58 |
| 9. Docs (README, api.http, DECISIONS, .env.example) | ✅ Done | 58/58 |
| 10. Fix the QA suite in qa/ | ✅ Done | 58/58 main + 26/26 QA |
| 11. Seat holds | ✅ Done | 69/69 |
| 12. Payments (mock provider) | ✅ Done | 82/82 main + 26/26 QA |
| 13. Email notifications (outbox) | ✅ Done | 92/92 main + 26/26 QA |
| 14. OpenAPI docs + refresh tokens | ✅ Done | 104/104 main + 26/26 QA |
| 15. CI + polish | ✅ Done | 104/104 main + 26/26 QA + 51/51 api.http |

## Notes by phase
- **Phase 2:** the schema is in `migrations/001_init.sql`. `tests/schema.test.ts` checks the rules straight against the database (no API): ends_at computation, the overlap exclusion, double-booking index, seat pricing, seat-in-hall, max 10 seats, started showtimes, movie soft-delete guard.
- **Phase 6:** both concurrency tests pass. 20 parallel requests for one seat give exactly one 201 and nineteen 409 `SEATS_TAKEN` (each listing the seat). 10 parallel requests for overlapping seat pairs never double-book.
- **Phase 7:** report tests use a hand-computed scenario on dates ~200 days ahead, so other test files can't affect the numbers.
- **Phase 8, bugs found and fixed:**
  - zod 4 applies `.default()` inside `.partial()`, so `PATCH /admin/movies/:id` was silently wiping `genreIds`/`description` when they were omitted. Fixed, with a regression test.
  - Changing a movie's duration left stale `ends_at` on future showtimes, which could hide overlaps. Fixed by migration 002 (re-sync trigger, rejected with 409 if it would overlap).
  - Oversized bodies returned 500. Now 413.
  - Also added: configurable `TRUST_PROXY`, a DB statement timeout, `/health` → 503 when the DB is down, `npm run seed:admin`, and a rate-limit test.
- **Phase 10:** the QA suite now runs against the live API: 26/26, typecheck clean, load script all green. It found **no real API bugs**. All 11 failures were test-side (env-var collision with Vite's `BASE_URL`, guessed field names, a nonexistent seat endpoint, flaky global-delta report checks, and three checks that passed vacuously). Each one and its fix is in `qa/QA_REPORT.md`. The load script: 50 users racing for one seat → exactly 1 × 201 and 49 × 409; 100 different seats at once → 100 × 201.
- **Phase 11:** holds are in `migrations/003_seat_holds.sql`. A GiST EXCLUDE on `(showtime_id, seat_id, tstzrange(held_at, expires_at))` makes holds exclusive while they are live, and expired ones stop counting without a sweeper. Triggers on `seat_holds` and `reservation_seats` lock the showtime row and refuse booked or held seats respectively. 20 parallel holds on one seat → exactly one 201. 10 holds racing 10 bookings for one seat → exactly one success.
- **Phase 12:** migrations 004 (enum values) and 005 (payments, refunds, idempotency keys, pending flow).
  - Bookings are `pending_payment` until `POST /reservations/:id/pay`. A declined mock charge (amount ending .13) gives 402 and frees the seats.
  - Unpaid seats free up at `payment_due_at`: lazily in the booking trigger, plus a sweeper job.
  - Cancelling a paid booking records a refund.
  - `Idempotency-Key` replays on both POSTs. A counting fake provider shows that retries and 5 parallel pays charge exactly once.
  - Reports now use captured payments minus refunds (tests updated).
- **Phase 13:** `migrations/006_notifications_outbox.sql`.
  - A trigger on reservation status changes queues emails in the same transaction; a rollback leaves no row.
  - The worker uses `FOR UPDATE SKIP LOCKED` (parallel workers send each email exactly once), with backoff of 30/60/120/240 s, then `failed` after 5 attempts.
  - Reminders are queued 2 h before the show and never twice.
  - `SmtpMailer` (nodemailer) is tested against an in-process SMTP server.
  - **Bug found and fixed:** a Postgres parameter-type error in the worker's retry branch.
- **Phase 14:**
  - `/docs` serves Swagger UI over an OpenAPI 3.1 document built from the same zod schemas the handlers use, and it validates with swagger-parser.
  - A two-way drift test fails if any route is undocumented or any documented route doesn't exist.
  - Refresh tokens (migration 007): 15-minute access JWTs, hashed rotating refresh tokens, family revocation on reuse, logout. 5 parallel refreshes of one token → exactly one success.
- **Phase 15:**
  - `.github/workflows/ci.yml` (Node 20 + 22 matrix; Postgres service; typecheck, build, migrate, seed, test, then the QA suite against the built API) passes `actionlint`.
  - Test tooling pinned to versions that support Node 20 *and* have no advisories (Vitest 4.1.12, swagger-parser 10.1).
  - ER diagram updated to all 15 tables and rendered with mermaid-cli: no parse errors, checked visually.
  - api.http rewritten to be re-runnable (`$guid`, `$datetime`), extended to every new endpoint, and run end to end against the live API: 51/51, twice in a row.
  - README rewritten for the new features; `.env.example` covers all 34 config keys (checked by script).

## Not done / caveats
- **GitHub Actions itself was not executed** (no remote here, and no git commands). The workflow passes `actionlint`, and I ran the same steps locally on Node 20 and 22. The first real run on GitHub is still the true test.
- **api.http was run with my own small runner** for the REST Client subset the file uses (in the session scratchpad, not the project), not inside the VS Code extension. The syntax is standard REST Client (`# @name`, `{{x.response.body…}}`, `{{$guid}}`, `{{$datetime "YYYY-MM-DD" 1 d}}`).
- **The SMTP mailer was tested against a minimal in-process SMTP server**, not a real mail provider (TLS and auth were not exercised).
- **Payment gateway reconciliation is a known shortcut** (marked `shortcut:` in code). If the provider times out, the payment stays `pending` and is failed after 5 minutes without asking the gateway. A real provider needs a webhook or status poll.
- Response bodies are not schema-described in OpenAPI (request bodies, params and status codes are). See DECISIONS.md.
- Running the QA suite repeatedly within 15 minutes against the default container can hit the auth rate limit (429). Start the API with `AUTH_RATE_LIMIT_MAX=100000` for repeated runs (see `qa/QA_REPORT.md`).
- No git commands were run. Nothing is committed.
