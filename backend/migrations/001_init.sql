-- Full schema for the hall booking prototype.
-- Conventions: money = integer kopecks; timestamps = timestamptz (UTC);
-- local "wall clock" values (working hours, price rules) = time in business timezone;
-- weekday = ISO 1 (Mon) .. 7 (Sun).
-- Every tenant-owned table carries business_id; child rows reference parents through
-- composite (id, business_id) foreign keys so a row can never point into another tenant.

CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Range of local wall-clock times, used to forbid overlapping working-hour intervals.
CREATE TYPE timerange AS RANGE (subtype = time);

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ───────────────────────────── identity ─────────────────────────────

CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       text NOT NULL UNIQUE CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  name        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- One row per OTP request; verify attempts are counted for rate limiting / lockout.
CREATE TABLE otp_challenges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone        text NOT NULL,
  code_hash    text NOT NULL,
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_challenges_phone_created_idx ON otp_challenges (phone, created_at DESC);

-- Opaque bearer sessions: only sha256(token) is stored.
CREATE TABLE sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

-- ───────────────────────────── tenants ─────────────────────────────

CREATE TABLE businesses (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 text NOT NULL CHECK (length(btrim(name)) > 0),
  slug                 text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$'),
  timezone             text NOT NULL DEFAULT 'Europe/Moscow',
  currency             text NOT NULL DEFAULT 'RUB' CHECK (currency = 'RUB'),
  cancel_policy_hours  integer NOT NULL DEFAULT 0 CHECK (cancel_policy_hours >= 0 AND cancel_policy_hours <= 720),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER businesses_updated_at BEFORE UPDATE ON businesses FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE business_members (
  business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('owner', 'admin')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, user_id)
);
CREATE INDEX business_members_user_idx ON business_members (user_id);

CREATE TABLE locations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(btrim(name)) > 0),
  address      text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, business_id)
);
CREATE INDEX locations_business_idx ON locations (business_id);
CREATE TRIGGER locations_updated_at BEFORE UPDATE ON locations FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────────────────────────── halls ─────────────────────────────

CREATE TABLE halls (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id          uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  location_id          uuid NOT NULL,
  name                 text NOT NULL CHECK (length(btrim(name)) > 0),
  description          text,
  capacity             integer CHECK (capacity IS NULL OR capacity > 0),
  area_m2              double precision CHECK (area_m2 IS NULL OR area_m2 > 0),
  base_price_per_hour  integer NOT NULL DEFAULT 0 CHECK (base_price_per_hour >= 0),
  min_duration_min     integer NOT NULL DEFAULT 60 CHECK (min_duration_min > 0 AND min_duration_min <= 1440),
  slot_step_min        integer NOT NULL DEFAULT 30 CHECK (slot_step_min IN (5, 10, 15, 20, 30, 60)),
  is_active            boolean NOT NULL DEFAULT true,
  sort_order           integer NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, business_id),
  FOREIGN KEY (location_id, business_id) REFERENCES locations (id, business_id) ON DELETE RESTRICT
);
CREATE INDEX halls_business_idx ON halls (business_id, sort_order);
CREATE INDEX halls_location_idx ON halls (location_id);
CREATE TRIGGER halls_updated_at BEFORE UPDATE ON halls FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Several intervals per day are allowed; no row for a weekday = closed. closes_at may be 24:00.
CREATE TABLE hall_working_hours (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hall_id   uuid NOT NULL REFERENCES halls (id) ON DELETE CASCADE,
  weekday   smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  opens_at  time NOT NULL,
  closes_at time NOT NULL,
  CHECK (closes_at > opens_at),
  CONSTRAINT hall_working_hours_no_overlap EXCLUDE USING gist (hall_id WITH =, weekday WITH =, timerange(opens_at, closes_at, '[)') WITH &&)
);
CREATE INDEX hall_working_hours_hall_idx ON hall_working_hours (hall_id, weekday);

-- ───────────────────────────── pricing ─────────────────────────────

-- hall_id NULL = applies to all halls of the business. Hall-specific beats general, then higher priority.
CREATE TABLE price_rules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  hall_id         uuid,
  name            text,
  weekdays        smallint[] NOT NULL CHECK (cardinality(weekdays) > 0 AND weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  time_from       time NOT NULL,
  time_to         time NOT NULL,
  price_per_hour  integer NOT NULL CHECK (price_per_hour >= 0),
  priority        integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (time_to > time_from),
  FOREIGN KEY (hall_id, business_id) REFERENCES halls (id, business_id) ON DELETE CASCADE
);
CREATE INDEX price_rules_business_idx ON price_rules (business_id, hall_id);
CREATE TRIGGER price_rules_updated_at BEFORE UPDATE ON price_rules FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE duration_discounts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id       uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  hall_id           uuid,
  min_duration_min  integer NOT NULL CHECK (min_duration_min > 0),
  percent           integer NOT NULL CHECK (percent BETWEEN 1 AND 100),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (hall_id, business_id) REFERENCES halls (id, business_id) ON DELETE CASCADE
);
CREATE INDEX duration_discounts_business_idx ON duration_discounts (business_id, hall_id);
CREATE TRIGGER duration_discounts_updated_at BEFORE UPDATE ON duration_discounts FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Exactly one of percent / amount (kopecks). code is matched case-insensitively.
CREATE TABLE promo_codes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  code         text NOT NULL CHECK (code ~ '^[A-Za-z0-9_-]{2,32}$'),
  percent      integer CHECK (percent IS NULL OR percent BETWEEN 1 AND 100),
  amount       integer CHECK (amount IS NULL OR amount > 0),
  valid_from   timestamptz,
  valid_to     timestamptz,
  max_uses     integer CHECK (max_uses IS NULL OR max_uses > 0),
  used_count   integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, business_id),
  CHECK ((percent IS NULL) <> (amount IS NULL)),
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to > valid_from),
  CHECK (max_uses IS NULL OR used_count <= max_uses)
);
CREATE UNIQUE INDEX promo_codes_business_code_uidx ON promo_codes (business_id, upper(code));
CREATE TRIGGER promo_codes_updated_at BEFORE UPDATE ON promo_codes FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────────────────────────── bookings ─────────────────────────────

-- Regular (recurring) bookings: a series groups the generated bookings.
CREATE TABLE booking_series (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  hall_id         uuid NOT NULL,
  client_user_id  uuid REFERENCES users (id) ON DELETE SET NULL,
  client_name     text NOT NULL,
  client_phone    text NOT NULL,
  rule            jsonb NOT NULL,           -- {interval_weeks, count, weekday, start_local, duration_min, ...}
  comment         text,
  created_by      uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, business_id),
  FOREIGN KEY (hall_id, business_id) REFERENCES halls (id, business_id) ON DELETE CASCADE
);
CREATE INDEX booking_series_business_idx ON booking_series (business_id);

CREATE TABLE bookings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  hall_id         uuid NOT NULL,
  client_user_id  uuid REFERENCES users (id) ON DELETE SET NULL,
  client_name     text NOT NULL,
  client_phone    text NOT NULL,
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  period          tstzrange GENERATED ALWAYS AS (tstzrange(starts_at, ends_at, '[)')) STORED,
  status          text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('pending', 'confirmed', 'cancelled')),
  payment_status  text NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'paid', 'refunded')),
  total_price     integer NOT NULL CHECK (total_price >= 0),
  price_breakdown jsonb NOT NULL DEFAULT '{}'::jsonb,
  promo_code_id   uuid,
  source          text NOT NULL CHECK (source IN ('admin', 'client', 'external')),
  external_ref    text,
  series_id       uuid,
  comment         text,
  version         integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by      uuid REFERENCES users (id) ON DELETE SET NULL,
  cancelled_at    timestamptz,
  cancel_reason   text,
  cancelled_by    text CHECK (cancelled_by IS NULL OR cancelled_by IN ('admin', 'client', 'external', 'system')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  FOREIGN KEY (hall_id, business_id) REFERENCES halls (id, business_id) ON DELETE RESTRICT,
  FOREIGN KEY (promo_code_id, business_id) REFERENCES promo_codes (id, business_id) ON DELETE SET NULL (promo_code_id),
  FOREIGN KEY (series_id, business_id) REFERENCES booking_series (id, business_id) ON DELETE SET NULL (series_id),
  -- The core integrity guarantee: no two live bookings of one hall overlap (SQLSTATE 23P01 → 409 SLOT_TAKEN).
  CONSTRAINT bookings_no_overlap EXCLUDE USING gist (hall_id WITH =, period WITH &&) WHERE (status <> 'cancelled')
);
CREATE INDEX bookings_business_starts_idx ON bookings (business_id, starts_at);
CREATE INDEX bookings_hall_period_idx ON bookings USING gist (hall_id, period);
CREATE INDEX bookings_client_idx ON bookings (client_user_id, starts_at DESC);
CREATE INDEX bookings_series_idx ON bookings (series_id) WHERE series_id IS NOT NULL;
CREATE UNIQUE INDEX bookings_external_ref_uidx ON bookings (business_id, external_ref) WHERE external_ref IS NOT NULL;
CREATE TRIGGER bookings_updated_at BEFORE UPDATE ON bookings FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────────────────────────── integrations ─────────────────────────────

-- Transactional outbox: written in the same transaction as the booking change.
CREATE TABLE outbox_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq           bigint GENERATED ALWAYS AS IDENTITY UNIQUE,   -- global order (per-aggregate ordering uses it)
  business_id   uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  aggregate_id  uuid NOT NULL,                               -- booking id
  type          text NOT NULL CHECK (type IN ('booking.created', 'booking.updated', 'booking.cancelled')),
  payload       jsonb NOT NULL,
  source        text NOT NULL CHECK (source IN ('admin', 'client', 'external', 'system')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz                                  -- set when fanned out into webhook_deliveries
);
CREATE INDEX outbox_events_undispatched_idx ON outbox_events (seq) WHERE dispatched_at IS NULL;
CREATE INDEX outbox_events_business_idx ON outbox_events (business_id, created_at DESC);

CREATE TABLE integration_endpoints (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  name         text NOT NULL,
  url          text NOT NULL CHECK (url ~ '^https?://'),
  secret       text NOT NULL,          -- HMAC key; needed in clear to sign, never returned except on create/rotate/reveal
  event_types  text[] NOT NULL DEFAULT ARRAY['booking.created', 'booking.updated', 'booking.cancelled'],
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, business_id),
  CHECK (event_types <@ ARRAY['booking.created', 'booking.updated', 'booking.cancelled'])
);
CREATE INDEX integration_endpoints_business_idx ON integration_endpoints (business_id);
CREATE TRIGGER integration_endpoints_updated_at BEFORE UPDATE ON integration_endpoints FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- status: pending (never tried / due) | failed (last attempt failed, retry scheduled) | delivered | dead (gave up)
CREATE TABLE webhook_deliveries (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id       uuid NOT NULL,
  endpoint_id       uuid NOT NULL,
  event_id          uuid NOT NULL REFERENCES outbox_events (id) ON DELETE CASCADE,
  event_seq         bigint NOT NULL,       -- copy of outbox_events.seq for ordering
  aggregate_id      uuid NOT NULL,         -- booking id, for per-booking ordering
  event_type        text NOT NULL,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'failed', 'delivered', 'dead')),
  attempts          integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  last_attempt_at   timestamptz,
  last_status_code  integer,
  last_error        text,
  delivered_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, event_id),
  FOREIGN KEY (endpoint_id, business_id) REFERENCES integration_endpoints (id, business_id) ON DELETE CASCADE
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at) WHERE status IN ('pending', 'failed');
CREATE INDEX webhook_deliveries_order_idx ON webhook_deliveries (endpoint_id, aggregate_id, event_seq);
CREATE INDEX webhook_deliveries_business_idx ON webhook_deliveries (business_id, created_at DESC);
CREATE TRIGGER webhook_deliveries_updated_at BEFORE UPDATE ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Inbound events from external systems; (endpoint_id, event_id) dedupes retries.
CREATE TABLE inbound_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid NOT NULL,
  endpoint_id     uuid NOT NULL,
  event_id        text NOT NULL,
  type            text NOT NULL,
  payload         jsonb NOT NULL,
  booking_id      uuid,
  result_status   integer NOT NULL,       -- HTTP status returned (replayed for duplicates)
  result_body     jsonb NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, event_id),
  FOREIGN KEY (endpoint_id, business_id) REFERENCES integration_endpoints (id, business_id) ON DELETE CASCADE
);
CREATE INDEX inbound_events_business_idx ON inbound_events (business_id, received_at DESC);

-- API keys for the external REST API: only sha256 is stored, key shown once.
CREATE TABLE api_keys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id   uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  name          text NOT NULL,
  key_prefix    text NOT NULL,              -- first chars, for display
  key_hash      text NOT NULL UNIQUE,
  created_by    uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  UNIQUE (id, business_id)
);
CREATE INDEX api_keys_business_idx ON api_keys (business_id);

-- Idempotency-Key store for mutating external API requests (24h).
-- response_status NULL = request in flight.
CREATE TABLE idempotency_keys (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
  api_key_id       uuid NOT NULL,
  key              text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  method           text NOT NULL,
  path             text NOT NULL,
  request_hash     text NOT NULL,
  response_status  integer,
  response_body    jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  UNIQUE (api_key_id, key),
  FOREIGN KEY (api_key_id, business_id) REFERENCES api_keys (id, business_id) ON DELETE CASCADE
);
CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);
