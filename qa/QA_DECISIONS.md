# QA Decisions & Assumptions

## 1. Workspace & Deliverables Location
- **Situation**: The active workspace is `C:\Users\HARDIK\Documents\Projects\booking system`, which is also where the backend codebase is being built. A sibling directory `booking system-qa` is not accessible within the sandbox (`Access is denied`).
- **Decision**: To strictly obey the rule of never creating, editing, or deleting any backend files (`src/`, `migrations/`, `tests/`, `package.json`, `tsconfig.json`, `README.md`, etc.), all QA deliverables (`package.json`, `.env.example`, `tests/`, `load/`, `QA_REPORT.md`, `QA_DECISIONS.md`) are placed in the isolated `qa/` subdirectory (`C:\Users\HARDIK\Documents\Projects\booking system\qa/`).

## 2. Configurable API Endpoints & Field Mapping
- Because the backend is being developed concurrently and `README.md` / `api.http` may not exist initially or may evolve during the night, the black-box test suite uses a central `tests/helpers/client.ts` API adapter.
- Once `README.md`, `api.http`, and route files are available, we re-read them before running the suite and align any path or payload field names in `tests/helpers/client.ts` without changing the business-rule assertions.
- Default `API_BASE_URL` is `http://localhost:3000` (configurable via `.env` / environment variables), with `ADMIN_EMAIL` and `ADMIN_PASSWORD` also configurable via `.env`.

## 3. Business Rule Assumptions (Pre-README)
- **Auth**: Signup (`POST /auth/signup` or `/api/auth/signup`) returns 201 (or 200) and login (`POST /auth/login`) returns a JWT token. Missing, expired, or tampered JWTs return `401`. Duplicate email returns `409` (or `400`).
- **Roles**: Regular users receive `403` on all `/admin/*` routes. Admins can promote a user to `admin`, and cannot demote themselves (`400` or `403`).
- **Movies**: Admin CRUD (`POST`, `PUT`/`PATCH`, `DELETE`), public or authenticated listing with `genre`, `search`/`q`, `page`, and `limit` query parameters.
- **Showtimes**: Overlapping showtimes in the same hall return `409`. Same time in a different hall is allowed (`201`). `GET` by `date` (`YYYY-MM-DD`) returns only showtimes on that date.
- **Seat Map**: Returns seats with availability (`available`/`isAvailable`/`status`) and price per seat type.
- **Reservations**:
  - Successful booking returns `201` with total price equal to the sum of seat prices.
  - Already-taken seat returns `409`.
  - Duplicate seat IDs in one request, seats from a different hall, >10 seats in one booking, or booking a showtime that has already started are rejected (`400` or `409`).
  - Cancelling own upcoming reservation succeeds and frees the seats.
  - Cancelling another user's reservation returns `403` or `404`.
  - Cancelling a past reservation returns `400` or `409`.
- **Reports**: Admin revenue equals sum of confirmed (non-cancelled) reservation seat prices; occupancy % = `(confirmed booked seats / total hall seats) * 100`.
- **Input Validation**: Invalid UUIDs/IDs, negative numbers, invalid dates, and missing required fields return `400` (never `500`).
