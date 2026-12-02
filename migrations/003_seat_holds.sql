-- 003: temporary seat holds during checkout.
--
-- One row per held seat; rows of one hold share hold_id. A hold occupies its seat for the time
-- range [held_at, expires_at). The EXCLUDE constraint forbids two holds on the same seat whose
-- ranges overlap, so an expired hold stops counting by itself: a new hold starting after
-- expires_at doesn't overlap it. Releasing or converting a hold deletes its rows.
--
-- Holds and bookings check each other in triggers. Both triggers lock the showtime row first,
-- so for one showtime they run one at a time and each sees the other's committed rows.

CREATE TABLE seat_holds (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  hold_id     uuid NOT NULL,
  user_id     int NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  showtime_id int NOT NULL REFERENCES showtimes (id),
  seat_id     int NOT NULL REFERENCES seats (id),
  held_at     timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  CHECK (expires_at > held_at),
  UNIQUE (hold_id, seat_id),
  CONSTRAINT seat_holds_no_overlap EXCLUDE USING gist (
    showtime_id WITH =,
    seat_id WITH =,
    tstzrange(held_at, expires_at) WITH &&
  )
);
CREATE INDEX seat_holds_expires_idx ON seat_holds (expires_at);

-- Seats that can't be held or booked right now, and why. Read by the seat map, availability
-- counts and the triggers below. (Phase 12 adds unpaid reservations here.)
CREATE VIEW blocked_seats AS
  SELECT showtime_id, seat_id, 'taken'::text AS reason
  FROM reservation_seats WHERE status = 'confirmed'
  UNION ALL
  SELECT showtime_id, seat_id, 'held'::text
  FROM seat_holds WHERE expires_at > now();

-- Holds: same showtime/seat rules as bookings, plus "not already booked" and max 10 seats per hold.
CREATE FUNCTION seat_holds_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st record;
  n  int;
BEGIN
  SELECT starts_at, hall_id, status INTO st FROM showtimes WHERE id = NEW.showtime_id FOR UPDATE;
  IF st.status <> 'scheduled' THEN
    RAISE EXCEPTION 'Showtime % is cancelled', NEW.showtime_id USING ERRCODE = 'MR409';
  END IF;
  IF st.starts_at <= now() THEN
    RAISE EXCEPTION 'Showtime % has already started', NEW.showtime_id USING ERRCODE = 'MR409';
  END IF;
  IF (SELECT hall_id FROM seats WHERE id = NEW.seat_id) IS DISTINCT FROM st.hall_id THEN
    RAISE EXCEPTION 'Seat % does not belong to the hall of showtime %', NEW.seat_id, NEW.showtime_id
      USING ERRCODE = 'MR400';
  END IF;
  IF EXISTS (SELECT 1 FROM blocked_seats
             WHERE showtime_id = NEW.showtime_id AND seat_id = NEW.seat_id AND reason = 'taken') THEN
    RAISE EXCEPTION 'Seat % is already booked', NEW.seat_id USING ERRCODE = 'MR409';
  END IF;
  SELECT count(*) INTO n FROM seat_holds WHERE hold_id = NEW.hold_id;
  IF n >= 10 THEN
    RAISE EXCEPTION 'A hold can contain at most 10 seats' USING ERRCODE = 'MR400';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER seat_holds_before_insert
  BEFORE INSERT ON seat_holds
  FOR EACH ROW EXECUTE FUNCTION seat_holds_before_insert();

-- Bookings: now also lock the showtime row and refuse seats someone holds. A hold is turned into
-- a booking by deleting the hold rows first, in the same transaction.
CREATE OR REPLACE FUNCTION reservation_seats_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st record;
  s  record;
  n  int;
BEGIN
  SELECT starts_at, hall_id, base_price, status INTO st FROM showtimes WHERE id = NEW.showtime_id FOR UPDATE;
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

  IF EXISTS (SELECT 1 FROM blocked_seats
             WHERE showtime_id = NEW.showtime_id AND seat_id = NEW.seat_id AND reason = 'held') THEN
    RAISE EXCEPTION 'Seat % is held by another checkout', NEW.seat_id USING ERRCODE = 'MR409';
  END IF;

  SELECT count(*) INTO n FROM reservation_seats WHERE reservation_id = NEW.reservation_id;
  IF n >= 10 THEN
    RAISE EXCEPTION 'A reservation can hold at most 10 seats' USING ERRCODE = 'MR400';
  END IF;

  NEW.price_paid := round(st.base_price * seat_multiplier(s.seat_type), 2);
  NEW.status := 'confirmed';
  RETURN NEW;
END $$;
