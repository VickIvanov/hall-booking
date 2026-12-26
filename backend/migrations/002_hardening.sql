-- Hardening after review: delivery leases with claim tokens, replay marking, OTP abuse tracking,
-- shared rate-limit counters, retention indexes, dead column cleanup.

-- ───────────── webhook deliveries: claim token + lease ─────────────
-- A claim sets claim_id + locked_until (and counts the attempt). The outcome of an attempt is written only by the
-- holder of the current claim_id, so a stale worker (lease expired, row re-claimed, or manually retried) can never
-- overwrite a newer outcome. replay = re-sent by a manual retry (consumers apply snapshots by booking.version).
ALTER TABLE webhook_deliveries
  ADD COLUMN claim_id     uuid,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN replay       boolean NOT NULL DEFAULT false;

CREATE INDEX webhook_deliveries_finished_idx ON webhook_deliveries (updated_at) WHERE status IN ('delivered', 'dead');
CREATE INDEX outbox_events_dispatched_idx ON outbox_events (dispatched_at) WHERE dispatched_at IS NOT NULL;

-- ───────────── inbound: per-booking watermark lookups ─────────────
CREATE INDEX inbound_events_booking_idx ON inbound_events (booking_id, received_at) WHERE booking_id IS NOT NULL;
CREATE INDEX inbound_events_received_idx ON inbound_events (received_at);

-- ───────────── OTP abuse tracking ─────────────
-- Who asked for a code (caps are per phone+IP, so a stranger cannot exhaust the owner's budget).
ALTER TABLE otp_challenges ADD COLUMN requested_ip text;
CREATE INDEX otp_challenges_expires_idx ON otp_challenges (expires_at);

-- Wrong codes per phone+IP: the attacker's address is locked out, not the phone.
CREATE TABLE otp_failures (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       text NOT NULL,
  ip          text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_failures_phone_ip_idx ON otp_failures (phone, ip, created_at DESC);
CREATE INDEX otp_failures_phone_idx ON otp_failures (phone, created_at DESC);

-- ───────────── shared rate-limit counters (all API replicas see the same buckets) ─────────────
CREATE UNLOGGED TABLE rate_limits (
  key       text PRIMARY KEY,
  count     integer NOT NULL,
  reset_at  timestamptz NOT NULL
);
CREATE INDEX rate_limits_reset_idx ON rate_limits (reset_at);

-- ───────────── sessions ─────────────
-- Never written; activity is not tracked per session.
ALTER TABLE sessions DROP COLUMN last_used_at;
CREATE INDEX sessions_expires_idx ON sessions (expires_at);
