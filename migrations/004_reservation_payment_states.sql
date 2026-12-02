-- 004: reservation states for the payment flow.
-- On its own because a new enum value can't be used in the same transaction that adds it
-- (005 uses them, and the migration runner wraps each file in a transaction).
--   pending_payment -> confirmed            (payment captured)
--   pending_payment -> failed | expired     (payment declined / not paid in time)
--   pending_payment | confirmed -> cancelled (by the user before the show)
ALTER TYPE reservation_status ADD VALUE IF NOT EXISTS 'pending_payment' BEFORE 'confirmed';
ALTER TYPE reservation_status ADD VALUE IF NOT EXISTS 'expired';
ALTER TYPE reservation_status ADD VALUE IF NOT EXISTS 'failed';
