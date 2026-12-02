-- 007: rotating refresh tokens.
-- Only a SHA-256 hash of each token is stored. Every login starts a family; each refresh replaces
-- the presented token with a new one in the same family (status 'rotated'). Presenting a rotated
-- token again means it leaked, so the whole family is revoked.

CREATE TABLE refresh_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     int NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  family_id   uuid NOT NULL,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz,
  -- why it stopped working: rotated (replaced by replaced_by), logout, or reuse (family revoked)
  revoked_reason text CHECK (revoked_reason IN ('rotated', 'logout', 'reuse')),
  replaced_by uuid REFERENCES refresh_tokens (id) ON DELETE SET NULL,
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX refresh_tokens_family_idx ON refresh_tokens (family_id);
CREATE INDEX refresh_tokens_expires_idx ON refresh_tokens (expires_at);
