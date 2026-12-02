-- 006: transactional outbox for emails.
--
-- Rows are written by a trigger on reservations, so an email is queued in the SAME transaction as
-- the status change that causes it, whichever code path made it: it commits or rolls back with it.
-- A worker (src/notifications) sends pending rows later. UNIQUE (reservation_id, kind) means a
-- reservation gets each kind of email at most once, which is what keeps the reminder job from
-- queueing a second reminder.

CREATE TYPE notification_kind AS ENUM ('booking_confirmation', 'cancellation', 'reminder');
CREATE TYPE notification_status AS ENUM ('pending', 'sent', 'failed');

CREATE TABLE notifications_outbox (
  id              int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind            notification_kind NOT NULL,
  reservation_id  int NOT NULL REFERENCES reservations (id),
  user_id         int NOT NULL REFERENCES users (id),
  recipient       citext NOT NULL,
  payload         jsonb NOT NULL,          -- snapshot of what the email says, taken when queued
  status          notification_status NOT NULL DEFAULT 'pending',
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  UNIQUE (reservation_id, kind)
);
-- The worker's queue scan.
CREATE INDEX notifications_outbox_due_idx ON notifications_outbox (next_attempt_at) WHERE status = 'pending';

-- Queues one email about a reservation, with a snapshot of its details. No-op if already queued.
CREATE FUNCTION enqueue_reservation_email(p_reservation int, p_kind notification_kind) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO notifications_outbox (kind, reservation_id, user_id, recipient, payload)
  SELECT p_kind, r.id, u.id, u.email, jsonb_build_object(
           'name', u.name,
           'reservationId', r.id,
           'movieTitle', m.title,
           'hallName', h.name,
           'startsAt', s.starts_at,
           'seats', (SELECT jsonb_agg(se.row_label || se.seat_number ORDER BY se.row_label, se.seat_number)
                     FROM reservation_seats rs JOIN seats se ON se.id = rs.seat_id
                     WHERE rs.reservation_id = r.id),
           'totalAmount', r.total_amount,
           'refundAmount', (SELECT sum(f.amount) FROM refunds f WHERE f.reservation_id = r.id))
  FROM reservations r
  JOIN users u ON u.id = r.user_id
  JOIN showtimes s ON s.id = r.showtime_id
  JOIN movies m ON m.id = s.movie_id
  JOIN halls h ON h.id = s.hall_id
  WHERE r.id = p_reservation
  ON CONFLICT (reservation_id, kind) DO NOTHING
$$;

CREATE FUNCTION reservations_enqueue_email() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'confirmed' THEN
    PERFORM enqueue_reservation_email(NEW.id, 'booking_confirmation');
  ELSIF NEW.status = 'cancelled' THEN
    PERFORM enqueue_reservation_email(NEW.id, 'cancellation');
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER reservations_enqueue_email
  AFTER UPDATE OF status ON reservations
  FOR EACH ROW WHEN (NEW.status <> OLD.status AND NEW.status IN ('confirmed', 'cancelled'))
  EXECUTE FUNCTION reservations_enqueue_email();
