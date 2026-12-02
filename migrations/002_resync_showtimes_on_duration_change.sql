-- 002: keep showtimes.ends_at correct when a movie's duration changes.
-- Touching starts_at re-runs showtimes_before_write, which recomputes ends_at; if a longer
-- running time now collides with the next show in the hall, the EXCLUDE constraint rejects the
-- whole update (23P01 -> 409). Started and past showtimes are history and are left alone.

CREATE FUNCTION movies_after_duration_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE showtimes SET starts_at = starts_at
  WHERE movie_id = NEW.id AND status = 'scheduled' AND starts_at > now();
  RETURN NULL;
END $$;

CREATE TRIGGER movies_after_duration_change
  AFTER UPDATE OF duration_minutes ON movies
  FOR EACH ROW WHEN (NEW.duration_minutes <> OLD.duration_minutes)
  EXECUTE FUNCTION movies_after_duration_change();
