# QA report

Black-box suite in `qa/`, run against the live API (`docker compose up -d`, then `cd qa && npm test`).

**Result: 11 files, 26 tests, all passing.** `npx tsc --noEmit` is clean. The load script (`npm run load`) passes every scenario.

**Real API bugs found: none.** Every failure came from the suite: it was written before the API's docs existed and guessed at names and shapes. Each fix below changes the test to match the API as specified in the task and documented in `README.md` / `api.http`. No business-rule assertion was weakened. Three checks that passed vacuously were made strict, and two more were added.

## Failures and what changed

| # | Where | What was wrong | Fix |
|---|---|---|---|
| 1 | `helpers/client.ts` | **No request could reach the server.** Vitest sets `process.env.BASE_URL = '/'` (a Vite built-in), which overrode the suite's `BASE_URL`. Every URL became `/auth/...` and threw `Invalid URL`. | Renamed the variable to `API_BASE_URL` (code, `.env.example`, `QA_DECISIONS.md`). |
| 2 | 04, 05, 05-seatmap-reservations, 06, 07, 08, load | Halls were created with `rows`, or with only a `name`. The API takes `totalRows` and `seatsPerRow` (the spec's `total_rows`, `seats_per_row`) and generates the seats itself. | `rows` → `totalRows`. Added a `createHall()` helper. |
| 3 | 05-seatmap-reservations, 06-reports | Seats were added with `POST /admin/halls/:id/seats` and a `vip` seat type. That endpoint doesn't exist: the spec says creating a hall auto-generates its seats, and the seat types are `regular`, `premium`, `recliner`. | Halls are created with `premiumRows` where a mix of types is needed. The other-hall seat id is read from the hall creation response. |
| 4 | every showtime creation | `startTime` was sent. The API field is `startsAt` (ISO 8601 with offset). | Renamed. |
| 5 | 03-movies | Genre filter sent `?genreId=`. The spec's parameter is `?genre=` (name or id). The unknown param was ignored, so the "other genre's movie is excluded" assertion failed. | `?genre=`. Also removed the unused `genreId` body field. |
| 6 | 04-showtimes | Expected `GET /showtimes?date=` to return a flat showtime list. The spec asks for "movies with their showtimes for that date, grouped by movie". | Added `flattenShowtimes()` and read the ids from the grouped shape. |
| 7 | 05-seatmap-reservations, 06-reservations | Read the booking total from `totalPrice` / `total`. The API returns `{ reservation: { totalAmount } }`. | Read `reservation.totalAmount`. |
| 8 | 06-reports, 07-reports | Read revenue from `totalRevenue` / `revenue` at the top level (the API has `totals.revenue`). The checks also measured a **global** revenue delta while other files book in parallel, so they would be flaky even with the right field. | Revenue is read with `from`/`to` = the test showtime's screening day and `groupBy=movie`, and the row for the test's own movie is used. Isolated from concurrent files. |
| 9 | 06-reports, 07-reports | Looked for the showtime on page 1 of the occupancy report (default 20 rows, sorted by start time across all showtimes, so it is rarely there). 07 passed an unsupported `showtimeId` filter. 06 wrapped its assertion in `if (found)`, so it **passed without checking anything**. Field name guessed as `occupancyPercent`. | Occupancy is queried for the screening day with `limit=100`, the row must be found, and `occupancyPct` is checked (25% and 10%). 06 now also asserts capacity, seats sold and revenue for the row, plus the top-movies entry. |
| 10 | 05-seatmap-reservations, 06-reservations | "Booking a started showtime is rejected" first tried to create a past showtime and **silently skipped** the check when the API refused (it always does). So the check never ran. | Now asserts that creating a past showtime is rejected (400). Booking a started showtime can't be set up black-box; the main suite covers it (`tests/reservations.test.ts` backdates a showtime in the database and expects 409). |
| 11 | 05-seatmap-reservations | Price check was only `price > 0`. | Now asserts the exact price per type (base 200: regular 200, premium 300) and that the hall has 6 premium seats. |

## Load test (`npm run load`, rate limit raised for the run)

| Scenario | Result |
|---|---|
| 50 users race for one seat | 1 × 201, 49 × 409, 0 other |
| 100 users book 100 different seats of one showtime at once | 100 × 201 |
| 10 identical overlapping showtimes created at once | 1 × 201, 9 × 409 |
| Read endpoints, 30 concurrent each | p95: `/health` 20 ms, `/movies` 37 ms, `/showtimes?date` 45 ms, seat map 47 ms |

Observation, not a bug: bookings for the *same showtime* are serialised by the showtime row lock, so 100 simultaneous bookings on one show take ~0.5 s at p50. This is the intended cost of the locking strategy (correctness first). Bookings for different showtimes don't contend.

To run the load script, start the API with a higher auth rate limit, because it signs up 100 users:
`AUTH_RATE_LIMIT_MAX=100000 docker compose up -d api`. Restart without the variable afterwards.

## Follow-up after the payments feature (Phase 12)
Bookings now start as `pending_payment`, and revenue counts captured payments minus refunds. The two report tests (06, 07) now pay for each booking with `POST /reservations/:id/pay` before checking revenue, and pay for the one they later cancel (it is refunded, so it still nets to zero). No assertion changed. Suite: 26/26 against the rebuilt container.

## Follow-up (Phase 15)
- Upgraded the suite's `vitest` from ^3 to ^4.1.12: 3.x has published advisories (tinypool prototype pollution, @vitest/mocker path traversal). `npm audit` is now clean, and 4.x still supports Node 20. 26/26 still pass.
- **Repeated runs can hit 429.** The API's auth limit is 100 signups/logins per IP per 15 minutes, and one suite run uses about 40. For back-to-back runs, start the API with `AUTH_RATE_LIMIT_MAX=100000 docker compose up -d api`, or restart it to reset the in-memory counter. CI starts the API with the higher limit.
- CI (`.github/workflows/ci.yml`) runs this suite against the built API after the main tests.
