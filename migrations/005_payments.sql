-- 005: payments, refunds, idempotency keys, and the pending_payment reservation flow.

ALTER TABLE reservations ADD COLUMN payment_due_at timestamptz;   -- set while pending_payment
-- The API creates reservations as pending_payment. The column default stays 'confirmed' for rows
-- written directly in SQL (seed data, a box-office import), which are treated as already settled.

-- Unpaid reservations block their seats too: widen the no-double-booking index (rule 1).
DROP INDEX reservation_seats_no_double_booking;
CREATE UNIQUE INDEX reservation_seats_no_double_booking
  ON reservation_seats (showtime_id, seat_id) WHERE status IN ('confirmed', 'pending_payment');

-- ---------------------------------------------------------------- payments & refunds
CREATE TYPE payment_status AS ENUM ('pending', 'captured', 'failed');
CREATE TYPE refund_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE payments (
  id             int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reservation_id int NOT NULL REFERENCES reservations (id),
  amount         numeric(10, 2) NOT NULL CHECK (amount > 0),
  currency       char(3) NOT NULL DEFAULT 'INR',
  status         payment_status NOT NULL DEFAULT 'pending',
  provider       text NOT NULL,
  provider_ref   text,
  failure_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_reservation_idx ON payments (reservation_id);
-- Never charge a reservation twice: at most one in-flight or captured payment each.
CREATE UNIQUE INDEX payments_one_active_per_reservation
  ON payments (reservation_id) WHERE status IN ('pending', 'captured');

CREATE TABLE refunds (
  id             int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id     int NOT NULL UNIQUE REFERENCES payments (id),   -- one refund per payment
  reservation_id int NOT NULL REFERENCES reservations (id),
  amount         numeric(10, 2) NOT NULL CHECK (amount > 0),
  status         refund_status NOT NULL DEFAULT 'pending',
  provider_ref   text,
  failure_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refunds_reservation_idx ON refunds (reservation_id);

-- Idempotency-Key records: the first response for (user, key) is stored and replayed.
CREATE TABLE idempotency_keys (
  user_id         int NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  key             text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_hash    text NOT NULL,
  status          text NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response_status int,
  response_body   jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);

-- A payment can only be started for a reservation that is waiting for one.
CREATE FUNCTION payments_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT status FROM reservations WHERE id = NEW.reservation_id) IS DISTINCT FROM 'pending_payment' THEN
    RAISE EXCEPTION 'Reservation % is not awaiting payment', NEW.reservation_id USING ERRCODE = 'MR409';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payments_before_insert BEFORE INSERT ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_before_insert();

-- ---------------------------------------------------------------- expiry
-- Expires unpaid reservations past their deadline (all, or one showtime's). A reservation with a
-- payment still in flight is left alone so a late provider answer can still confirm it.
CREATE FUNCTION expire_stale_reservations(p_showtime int) RETURNS int LANGUAGE sql AS $$
  WITH expired AS (
    UPDATE reservations r SET status = 'expired'
    WHERE r.status = 'pending_payment' AND r.payment_due_at <= now()
      AND (p_showtime IS NULL OR r.showtime_id = p_showtime)
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.reservation_id = r.id AND p.status = 'pending')
    RETURNING 1
  )
  SELECT count(*)::int FROM expired
$$;

-- Seats nobody else may hold or book right now. Unpaid seats count until their deadline.
CREATE OR REPLACE VIEW blocked_seats AS
  SELECT rs.showtime_id, rs.seat_id, 'taken'::text AS reason
  FROM reservation_seats rs JOIN reservations r ON r.id = rs.reservation_id
  WHERE rs.status = 'confirmed'
     OR (rs.status = 'pending_payment'
         AND (r.payment_due_at > now()
              OR EXISTS (SELECT 1 FROM payments p WHERE p.reservation_id = r.id AND p.status = 'pending')))
  UNION ALL
  SELECT showtime_id, seat_id, 'held'::text
  FROM seat_holds WHERE expires_at > now();

-- ---------------------------------------------------------------- triggers, updated
-- Seat rows copy their reservation's status; stale unpaid reservations of the showtime are
-- expired first, so their seats leave the unique index before this insert is checked.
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

  PERFORM expire_stale_reservations(NEW.showtime_id);

  NEW.price_paid := round(st.base_price * seat_multiplier(s.seat_type), 2);
  NEW.status := (SELECT status FROM reservations WHERE id = NEW.reservation_id);
  RETURN NEW;
END $$;

-- Allowed status changes (rule 4 included); anything else is refused.
CREATE OR REPLACE FUNCTION reservations_before_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'cancelled' AND OLD.status IN ('confirmed', 'pending_payment') THEN
    IF (SELECT starts_at FROM showtimes WHERE id = NEW.showtime_id) <= now() THEN
      RAISE EXCEPTION 'Cannot cancel a reservation for a showtime that has already started'
        USING ERRCODE = 'MR409';
    END IF;
    NEW.cancelled_at := coalesce(NEW.cancelled_at, now());
  ELSIF OLD.status = 'pending_payment' AND NEW.status IN ('confirmed', 'expired', 'failed') THEN
    NEW.payment_due_at := OLD.payment_due_at;  -- kept for the record
  ELSE
    RAISE EXCEPTION 'A reservation cannot go from % to %', OLD.status, NEW.status USING ERRCODE = 'MR409';
  END IF;
  RETURN NEW;
END $$;

-- Seats follow every reservation status change (cancelled/expired/failed seats are freed).
DROP TRIGGER reservations_after_cancel ON reservations;
DROP FUNCTION reservations_after_cancel();
CREATE FUNCTION reservations_after_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE reservation_seats SET status = NEW.status
  WHERE reservation_id = NEW.id AND status <> NEW.status;
  RETURN NULL;
END $$;
CREATE TRIGGER reservations_after_status
  AFTER UPDATE OF status ON reservations
  FOR EACH ROW WHEN (NEW.status <> OLD.status)
  EXECUTE FUNCTION reservations_after_status();

-- Rule 7 and the showtime guards now also count unpaid (pending) bookings.
CREATE OR REPLACE FUNCTION movies_before_soft_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM showtimes s
    JOIN reservation_seats rs ON rs.showtime_id = s.id AND rs.status IN ('confirmed', 'pending_payment')
    WHERE s.movie_id = NEW.id AND s.starts_at > now()
  ) THEN
    RAISE EXCEPTION 'Movie % has future showtimes with reservations', NEW.id USING ERRCODE = 'MR409';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION showtimes_before_write() RETURNS trigger LANGUAGE plpgsql AS $$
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
                 WHERE showtime_id = OLD.id AND status IN ('confirmed', 'pending_payment')) THEN
    RAISE EXCEPTION 'Showtime % has reservations', OLD.id USING ERRCODE = 'MR409';
  END IF;
  RETURN NEW;
END $$;
