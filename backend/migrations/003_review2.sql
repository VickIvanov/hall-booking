-- Review round 2: sync cursor for the external API, sign-up throttling, idempotency replay headers,
-- night tariffs across midnight.

-- ───────────── bookings: commit-safe change cursor ─────────────
-- Every insert/update stamps the writing transaction id (xid8) and a sequence number. Consumers page with the
-- cursor (change_xid, change_seq) and only rows of transactions older than the oldest still running one are
-- returned (pg_snapshot_xmin), so a transaction that commits late can never land behind a consumer's cursor, and
-- rows written by one transaction (a series) are ordered by change_seq — paging through them never repeats.
CREATE SEQUENCE bookings_change_seq;
ALTER TABLE bookings
  ADD COLUMN change_xid xid8,
  ADD COLUMN change_seq bigint;
UPDATE bookings SET change_xid = pg_current_xact_id(), change_seq = s.seq
  FROM (SELECT id, nextval('bookings_change_seq') AS seq FROM (SELECT id FROM bookings ORDER BY updated_at, id) o) s
  WHERE bookings.id = s.id;
ALTER TABLE bookings
  ALTER COLUMN change_xid SET NOT NULL,
  ALTER COLUMN change_seq SET NOT NULL;

CREATE OR REPLACE FUNCTION bookings_stamp_change() RETURNS trigger AS $$
BEGIN
  NEW.change_xid = pg_current_xact_id();
  NEW.change_seq = nextval('bookings_change_seq');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER bookings_change_stamp BEFORE INSERT OR UPDATE ON bookings
  FOR EACH ROW EXECUTE FUNCTION bookings_stamp_change();
CREATE INDEX bookings_change_cursor_idx ON bookings (business_id, change_xid, change_seq);

-- ───────────── sign-up throttling ─────────────
-- Address that created the account (new accounts per address are capped).
ALTER TABLE users ADD COLUMN signup_ip text;
CREATE INDEX users_signup_ip_idx ON users (signup_ip, created_at DESC) WHERE signup_ip IS NOT NULL;
CREATE INDEX otp_challenges_ip_created_idx ON otp_challenges (requested_ip, created_at DESC);

-- ───────────── idempotency: headers replayed with the stored response ─────────────
ALTER TABLE idempotency_keys ADD COLUMN response_etag text;

-- ───────────── price rules: a night tariff may cross midnight (time_to < time_from) ─────────────
ALTER TABLE price_rules DROP CONSTRAINT price_rules_check;
ALTER TABLE price_rules ADD CONSTRAINT price_rules_check CHECK (time_to <> time_from);

-- ───────────── webhook deliveries of paused endpoints are parked out of the due scan ─────────────
-- Waiting deliveries of a paused endpoint get next_attempt_at = 9999-01-01 (PAUSED_UNTIL in delivery.ts), so the
-- claim's index scan over due rows never walks a paused backlog; resuming makes them due again. A trigger, so every
-- way of toggling is_active (API, SQL, future modules) keeps the deliveries consistent.
CREATE OR REPLACE FUNCTION integration_endpoints_park_deliveries() RETURNS trigger AS $$
BEGIN
  IF NEW.is_active THEN
    UPDATE webhook_deliveries SET next_attempt_at = now()
      WHERE endpoint_id = NEW.id AND status IN ('pending', 'failed') AND next_attempt_at >= '9999-01-01';
  ELSE
    UPDATE webhook_deliveries SET next_attempt_at = '9999-01-01'
      WHERE endpoint_id = NEW.id AND status IN ('pending', 'failed')
        AND (locked_until IS NULL OR locked_until <= now());
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER integration_endpoints_park AFTER UPDATE OF is_active ON integration_endpoints
  FOR EACH ROW WHEN (OLD.is_active IS DISTINCT FROM NEW.is_active)
  EXECUTE FUNCTION integration_endpoints_park_deliveries();
UPDATE webhook_deliveries d SET next_attempt_at = '9999-01-01'
  FROM integration_endpoints e
  WHERE e.id = d.endpoint_id AND NOT e.is_active AND d.status IN ('pending', 'failed');
