-- QA pass: delivery attempt history survives a manual retry; repeated inbound events are visible in the log.

-- ───────────── webhook_deliveries: attempts across manual retries ─────────────
-- `attempts` stays the retry budget of the current run (a manual retry resets it to 0, so the delivery gets a fresh
-- backoff schedule). `total_attempts` counts every attempt ever made and `manual_retries` how many times an admin
-- re-queued the delivery — the log can say «3 попытки, затем ручной повтор» instead of a bare 0.
ALTER TABLE webhook_deliveries
  ADD COLUMN total_attempts integer NOT NULL DEFAULT 0 CHECK (total_attempts >= 0),
  ADD COLUMN manual_retries integer NOT NULL DEFAULT 0 CHECK (manual_retries >= 0);
UPDATE webhook_deliveries SET total_attempts = attempts WHERE attempts > 0;

-- ───────────── inbound_events: duplicates ─────────────
-- A repeated event (same endpoint + event_id) replays the stored result without a second effect; the log row counts
-- the repeats so the admin sees that the external system sent it more than once.
ALTER TABLE inbound_events
  ADD COLUMN duplicate_count integer NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
  ADD COLUMN last_duplicate_at timestamptz;
