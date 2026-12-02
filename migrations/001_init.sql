-- 001_init: full schema for the movie reservation service.
-- Business rules are enforced here (constraints + triggers), not only in application code.
-- Trigger errors use custom SQLSTATEs that the API maps to HTTP statuses:
--   MR400 -> 400 Bad Request, MR409 -> 409 Conflict.

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TYPE user_role AS ENUM ('user', 'admin');
CREATE TYPE seat_type AS ENUM ('regular', 'premium', 'recliner');
CREATE TYPE showtime_status AS ENUM ('scheduled', 'cancelled');
CREATE TYPE reservation_status AS ENUM ('confirmed', 'cancelled');

-- ---------------------------------------------------------------- users
CREATE TABLE users (
  id            int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  email         citext NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role          user_role NOT NULL DEFAULT 'user',
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- catalogue
CREATE TABLE genres (
  id   int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name citext NOT NULL UNIQUE CHECK (length(btrim(name)) BETWEEN 1 AND 50)
);

CREATE TABLE movies (
  id               int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title            text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  description      text NOT NULL DEFAULT '',
  poster_url       text,
  duration_minutes int NOT NULL CHECK (duration_minutes BETWEEN 1 AND 600),
  rating           text,          -- content certification, e.g. 'U', 'UA', 'A'
  release_date     date,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz    -- soft delete
);
CREATE INDEX movies_active_title_idx ON movies (lower(title)) WHERE deleted_at IS NULL;

CREATE TABLE movie_genres (
  movie_id int NOT NULL REFERENCES movies (id) ON DELETE CASCADE,
  genre_id int NOT NULL REFERENCES genres (id) ON DELETE CASCADE,
  PRIMARY KEY (movie_id, genre_id)
);
CREATE INDEX movie_genres_genre_idx ON movie_genres (genre_id);

-- ---------------------------------------------------------------- venue
CREATE TABLE halls (
  id            int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name          citext NOT NULL UNIQUE CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  total_rows    int NOT NULL CHECK (total_rows BETWEEN 1 AND 26),   -- rows are labelled A..Z
  seats_per_row int NOT NULL CHECK (seats_per_row BETWEEN 1 AND 50),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE seats (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  hall_id     int NOT NULL REFERENCES halls (id) ON DELETE CASCADE,
  row_label   text NOT NULL,
  seat_number int NOT NULL CHECK (seat_number > 0),
  seat_type   seat_type NOT NULL DEFAULT 'regular',
  UNIQUE (hall_id, row_label, seat_number)
);

-- Rule 5: price multiplier per seat type, in one place.
CREATE FUNCTION seat_multiplier(t seat_type) RETURNS numeric
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE t WHEN 'regular' THEN 1.0 WHEN 'premium' THEN 1.5 WHEN 'recliner' THEN 2.0 END
$$;

-- ---------------------------------------------------------------- showtimes
CREATE TABLE showtimes (
  id         int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  movie_id   int NOT NULL REFERENCES movies (id),
  hall_id    int NOT NULL REFERENCES halls (id),
  starts_at  timestamptz NOT NULL,
  ends_at    timestamptz NOT NULL,      -- always computed by trigger
  base_price numeric(10, 2) NOT NULL CHECK (base_price >= 0),
  status     showtime_status NOT NULL DEFAULT 'scheduled',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  -- Rule 2: no two live showtimes in the same hall may overlap. '[)' ranges allow back-to-back.
  CONSTRAINT showtimes_no_overlap EXCLUDE USING gist (
    hall_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (status <> 'cancelled')
);
CREATE INDEX showtimes_starts_at_idx ON showtimes (starts_at);
CREATE INDEX showtimes_movie_starts_idx ON showtimes (movie_id, starts_at);

-- ---------------------------------------------------------------- reservations
CREATE TABLE reservations (
  id           int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      int NOT NULL REFERENCES users (id),
  showtime_id  int NOT NULL REFERENCES showtimes (id),
  status       reservation_status NOT NULL DEFAULT 'confirmed',
  total_amount numeric(10, 2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  UNIQUE (id, showtime_id),   -- target of the composite FK below
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);
CREATE INDEX reservations_user_idx ON reservations (user_id, created_at DESC);
CREATE INDEX reservations_showtime_idx ON reservations (showtime_id);

CREATE TABLE reservation_seats (
  id             int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reservation_id int NOT NULL,
  showtime_id    int NOT NULL,
  seat_id        int NOT NULL REFERENCES seats (id),
  price_paid     numeric(10, 2) NOT NULL CHECK (price_paid >= 0),  -- set by trigger, frozen
  status         reservation_status NOT NULL DEFAULT 'confirmed',
  -- The seat row's showtime must be the reservation's showtime.
  FOREIGN KEY (reservation_id, showtime_id) REFERENCES reservations (id, showtime_id) ON DELETE CASCADE,
  -- Rule 6: no duplicate seats in one reservation.
  UNIQUE (reservation_id, seat_id)
);
-- Rule 1: a seat can be confirmed at most once per showtime.
CREATE UNIQUE INDEX reservation_seats_no_double_booking
  ON reservation_seats (showtime_id, seat_id) WHERE status = 'confirmed';

-- ================================================================ triggers

-- Showtimes: compute ends_at (duration + 15 min cleaning), refuse deleted movies,
-- refuse moving/cancelling a showtime that has confirmed seats.
CREATE FUNCTION showtimes_before_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  m record;
BEGIN
  SELECT duration_minutes, deleted_at INTO m FROM movies WHERE id = NEW.movie_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Movie % does not exist', NEW.movie_id USING ERRCODE = 'MR400';
  END IF;
  IF m.deleted_at IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.movie_id <> OLD.movie_id) THEN
    RAISE EXCEPTION 'Movie % is deleted', NEW.movie_id USING ERRCODE = 'MR409';
  END IF;

  NEW.ends_at := NEW.starts_at + make_interval(mins => m.duration_minutes + 15);

  IF TG_OP = 'UPDATE'
     AND (NEW.hall_id <> OLD.hall_id OR NEW.movie_id <> OLD.movie_id
          OR (NEW.status = 'cancelled' AND OLD.status <> 'cancelled'))
     AND EXISTS (SELECT 1 FROM reservation_seats
                 WHERE showtime_id = OLD.id AND status = 'confirmed') THEN
    RAISE EXCEPTION 'Showtime % has confirmed reservations', OLD.id USING ERRCODE = 'MR409';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER showtimes_before_write
  BEFORE INSERT OR UPDATE ON showtimes
  FOR EACH ROW EXECUTE FUNCTION showtimes_before_write();

-- Reservation seats: rules 3, 5, 6 (hall membership, max 10).
CREATE FUNCTION reservation_seats_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st record;
  s  record;
  n  int;
BEGIN
  SELECT starts_at, hall_id, base_price, status INTO st FROM showtimes WHERE id = NEW.showtime_id;
  IF st.status <> 'scheduled' THEN
    RAISE EXCEPTION 'Showtime % is cancelled', NEW.showtime_id USING ERRCODE = 'MR409';
  END IF;
  IF st.starts_at <= now() THEN
    RAISE EXCEPTION 'Showtime % has already started', NEW.showtime_id USING ERRCODE = 'MR409';
  END IF;

  SELECT hall_id, seat_type INTO s FROM seats WHERE id = NEW.seat_id;
  IF s.hall_id IS DISTINCT FROM st.hall_id THEN
    RAISE EXCEPTION 'Seat % does not belong to the hall of showtime %', NEW.seat_id, NEW.showtime_id
      USING ERRCODE = 'MR400';
  END IF;

  SELECT count(*) INTO n FROM reservation_seats WHERE reservation_id = NEW.reservation_id;
  IF n >= 10 THEN
    RAISE EXCEPTION 'A reservation can hold at most 10 seats' USING ERRCODE = 'MR400';
  END IF;

  NEW.price_paid := round(st.base_price * seat_multiplier(s.seat_type), 2);
  NEW.status := 'confirmed';
  RETURN NEW;
END $$;

CREATE TRIGGER reservation_seats_before_insert
  BEFORE INSERT ON reservation_seats
  FOR EACH ROW EXECUTE FUNCTION reservation_seats_before_insert();

-- Reservations: rule 4 (no cancelling after start, no un-cancelling) and cascade to seats.
CREATE FUNCTION reservations_before_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'confirmed' AND NEW.status = 'cancelled' THEN
    IF (SELECT starts_at FROM showtimes WHERE id = NEW.showtime_id) <= now() THEN
      RAISE EXCEPTION 'Cannot cancel a reservation for a showtime that has already started'
        USING ERRCODE = 'MR409';
    END IF;
    NEW.cancelled_at := coalesce(NEW.cancelled_at, now());
  ELSIF OLD.status = 'cancelled' AND NEW.status = 'confirmed' THEN
    RAISE EXCEPTION 'A cancelled reservation cannot be reinstated' USING ERRCODE = 'MR409';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER reservations_before_status
  BEFORE UPDATE OF status ON reservations
  FOR EACH ROW EXECUTE FUNCTION reservations_before_status();

CREATE FUNCTION reservations_after_cancel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE reservation_seats SET status = 'cancelled'
  WHERE reservation_id = NEW.id AND status = 'confirmed';
  RETURN NULL;
END $$;

CREATE TRIGGER reservations_after_cancel
  AFTER UPDATE OF status ON reservations
  FOR EACH ROW WHEN (NEW.status = 'cancelled' AND OLD.status = 'confirmed')
  EXECUTE FUNCTION reservations_after_cancel();

-- Movies: rule 7, no soft delete while future showtimes hold confirmed seats.
CREATE FUNCTION movies_before_soft_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM showtimes s
    JOIN reservation_seats rs ON rs.showtime_id = s.id AND rs.status = 'confirmed'
    WHERE s.movie_id = NEW.id AND s.starts_at > now()
  ) THEN
    RAISE EXCEPTION 'Movie % has future showtimes with confirmed reservations', NEW.id
      USING ERRCODE = 'MR409';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER movies_before_soft_delete
  BEFORE UPDATE OF deleted_at ON movies
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION movies_before_soft_delete();
