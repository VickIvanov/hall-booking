/**
 * Kysely table types — hand-written to mirror migrations/*.sql exactly. Update together with migrations:
 * test/db-types.test.ts compares every table/column here with information_schema of the migrated database.
 * Notes: timestamptz → Date; time → string "HH:MM:SS"; jsonb → unknown/typed; int8 → number (parser set in db/index.ts);
 * smallint[] / text[] → arrays.
 */
import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';
import type { PriceBreakdown } from '@hb/shared';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type UpdatedAt = ColumnType<Date, Date | string | undefined, Date | string>;
/** Json column: read as T, written as T (kysely-pg serializes objects; arrays must be JSON.stringify'ed). */
type Json<T> = ColumnType<T, T | string, T | string>;

export interface UsersTable {
  id: Generated<string>;
  phone: string;
  name: string | null;
  /** Address that created the account (sign-up throttling). */
  signup_ip: string | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface OtpChallengesTable {
  id: Generated<string>;
  phone: string;
  code_hash: string;
  attempts: Generated<number>;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: CreatedAt;
  requested_ip: string | null;
}

export interface OtpFailuresTable {
  id: Generated<string>;
  phone: string;
  ip: string;
  created_at: CreatedAt;
}

export interface RateLimitsTable {
  key: string;
  count: number;
  reset_at: Timestamp;
}

export interface SessionsTable {
  id: Generated<string>;
  user_id: string;
  token_hash: string;
  created_at: CreatedAt;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
}

export interface BusinessesTable {
  id: Generated<string>;
  name: string;
  slug: string;
  timezone: Generated<string>;
  currency: Generated<'RUB'>;
  cancel_policy_hours: Generated<number>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** Slugs a business used before: still resolve to it and cannot be claimed by another tenant (migration 004). */
export interface BusinessSlugHistoryTable {
  slug: string;
  business_id: string;
  created_at: CreatedAt;
}

export interface BusinessMembersTable {
  business_id: string;
  user_id: string;
  role: 'owner' | 'admin';
  created_at: CreatedAt;
}

export interface LocationsTable {
  id: Generated<string>;
  business_id: string;
  name: string;
  address: string | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface HallsTable {
  id: Generated<string>;
  business_id: string;
  location_id: string;
  name: string;
  description: string | null;
  capacity: number | null;
  area_m2: number | null;
  base_price_per_hour: Generated<number>;
  min_duration_min: Generated<number>;
  slot_step_min: Generated<number>;
  is_active: Generated<boolean>;
  sort_order: Generated<number>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface HallWorkingHoursTable {
  id: Generated<string>;
  hall_id: string;
  weekday: number;
  /** "HH:MM:SS" on read; "HH:MM" accepted on write. "24:00:00" possible for closes_at. */
  opens_at: string;
  closes_at: string;
}

export interface PriceRulesTable {
  id: Generated<string>;
  business_id: string;
  hall_id: string | null;
  name: string | null;
  weekdays: number[];
  time_from: string;
  time_to: string;
  price_per_hour: number;
  priority: Generated<number>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface DurationDiscountsTable {
  id: Generated<string>;
  business_id: string;
  hall_id: string | null;
  min_duration_min: number;
  percent: number;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface PromoCodesTable {
  id: Generated<string>;
  business_id: string;
  code: string;
  percent: number | null;
  amount: number | null;
  valid_from: Timestamp | null;
  valid_to: Timestamp | null;
  max_uses: number | null;
  used_count: Generated<number>;
  is_active: Generated<boolean>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface SeriesRule {
  first_starts_at: string;
  duration_min: number;
  count: number;
  interval_weeks: number;
}

export interface BookingSeriesTable {
  id: Generated<string>;
  business_id: string;
  hall_id: string;
  client_user_id: string | null;
  client_name: string;
  client_phone: string;
  rule: Json<SeriesRule>;
  comment: string | null;
  created_by: string | null;
  created_at: CreatedAt;
}

export type BookingStatusDb = 'pending' | 'confirmed' | 'cancelled';
export type PaymentStatusDb = 'unpaid' | 'paid' | 'refunded';
export type BookingSourceDb = 'admin' | 'client' | 'external';
export type CancelledByDb = 'admin' | 'client' | 'external' | 'system';

export interface BookingsTable {
  id: Generated<string>;
  business_id: string;
  hall_id: string;
  client_user_id: string | null;
  client_name: string;
  client_phone: string;
  starts_at: Timestamp;
  ends_at: Timestamp;
  /** GENERATED tstzrange — never insert/update; use in raw SQL only. */
  period: ColumnType<string, never, never>;
  status: Generated<BookingStatusDb>;
  payment_status: Generated<PaymentStatusDb>;
  total_price: number;
  price_breakdown: Json<PriceBreakdown>;
  promo_code_id: string | null;
  source: BookingSourceDb;
  external_ref: string | null;
  series_id: string | null;
  comment: string | null;
  version: Generated<number>;
  created_by: string | null;
  cancelled_at: Timestamp | null;
  cancel_reason: string | null;
  cancelled_by: CancelledByDb | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  /** Change cursor (set by trigger): writing transaction id (xid8, as string) and per-write sequence (bigint). */
  change_xid: ColumnType<string, never, never>;
  change_seq: ColumnType<string, never, never>;
}

export type OutboxEventType = 'booking.created' | 'booking.updated' | 'booking.cancelled';
export type EventSourceDb = 'admin' | 'client' | 'external' | 'system';

export interface OutboxEventsTable {
  id: Generated<string>;
  seq: ColumnType<number, never, never>;
  business_id: string;
  aggregate_id: string;
  type: OutboxEventType;
  payload: Json<unknown>;
  source: EventSourceDb;
  created_at: CreatedAt;
  dispatched_at: Timestamp | null;
}

export interface IntegrationEndpointsTable {
  id: Generated<string>;
  business_id: string;
  name: string;
  url: string;
  secret: string;
  event_types: Generated<OutboxEventType[]>;
  is_active: Generated<boolean>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export type DeliveryStatusDb = 'pending' | 'failed' | 'delivered' | 'dead';

export interface WebhookDeliveriesTable {
  id: Generated<string>;
  business_id: string;
  endpoint_id: string;
  event_id: string;
  event_seq: number;
  aggregate_id: string;
  event_type: OutboxEventType;
  status: Generated<DeliveryStatusDb>;
  attempts: Generated<number>;
  next_attempt_at: Generated<Date>;
  last_attempt_at: Timestamp | null;
  last_status_code: number | null;
  last_error: string | null;
  delivered_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  /** Current claim (lease) token; only its holder may record the attempt's outcome. */
  claim_id: string | null;
  locked_until: Timestamp | null;
  /** Every attempt ever made (not reset by a manual retry, unlike `attempts`). */
  total_attempts: Generated<number>;
  /** How many times an admin re-queued the delivery. */
  manual_retries: Generated<number>;
  /** Re-sent by a manual retry (X-Webhook-Replay: 1). */
  replay: Generated<boolean>;
}

export interface InboundEventsTable {
  id: Generated<string>;
  business_id: string;
  endpoint_id: string;
  event_id: string;
  type: string;
  payload: Json<unknown>;
  booking_id: string | null;
  result_status: number;
  result_body: Json<unknown>;
  received_at: CreatedAt;
  /** Repeats of this event (same endpoint + event_id) answered with the stored result. */
  duplicate_count: Generated<number>;
  last_duplicate_at: Timestamp | null;
}

export interface ApiKeysTable {
  id: Generated<string>;
  business_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  created_by: string | null;
  created_at: CreatedAt;
  last_used_at: Timestamp | null;
  revoked_at: Timestamp | null;
}

export interface IdempotencyKeysTable {
  id: Generated<string>;
  business_id: string;
  api_key_id: string;
  key: string;
  method: string;
  path: string;
  request_hash: string;
  response_status: number | null;
  response_body: Json<unknown> | null;
  /** ETag header of the stored response (replayed with it). */
  response_etag: string | null;
  created_at: CreatedAt;
  expires_at: Generated<Date>;
}

export interface DB {
  users: UsersTable;
  otp_challenges: OtpChallengesTable;
  otp_failures: OtpFailuresTable;
  rate_limits: RateLimitsTable;
  sessions: SessionsTable;
  businesses: BusinessesTable;
  business_slug_history: BusinessSlugHistoryTable;
  business_members: BusinessMembersTable;
  locations: LocationsTable;
  halls: HallsTable;
  hall_working_hours: HallWorkingHoursTable;
  price_rules: PriceRulesTable;
  duration_discounts: DurationDiscountsTable;
  promo_codes: PromoCodesTable;
  booking_series: BookingSeriesTable;
  bookings: BookingsTable;
  outbox_events: OutboxEventsTable;
  integration_endpoints: IntegrationEndpointsTable;
  webhook_deliveries: WebhookDeliveriesTable;
  inbound_events: InboundEventsTable;
  api_keys: ApiKeysTable;
  idempotency_keys: IdempotencyKeysTable;
}

export type User = Selectable<UsersTable>;
export type Business = Selectable<BusinessesTable>;
export type Location = Selectable<LocationsTable>;
export type Hall = Selectable<HallsTable>;
export type NewHall = Insertable<HallsTable>;
export type HallUpdate = Updateable<HallsTable>;
export type WorkingHoursRow = Selectable<HallWorkingHoursTable>;
export type PriceRule = Selectable<PriceRulesTable>;
export type DurationDiscount = Selectable<DurationDiscountsTable>;
export type PromoCode = Selectable<PromoCodesTable>;
export type BookingSeries = Selectable<BookingSeriesTable>;
export type Booking = Selectable<BookingsTable>;
export type NewBooking = Insertable<BookingsTable>;
export type BookingUpdate = Updateable<BookingsTable>;
export type OutboxEvent = Selectable<OutboxEventsTable>;
export type IntegrationEndpoint = Selectable<IntegrationEndpointsTable>;
export type WebhookDelivery = Selectable<WebhookDeliveriesTable>;
export type InboundEvent = Selectable<InboundEventsTable>;
export type ApiKey = Selectable<ApiKeysTable>;
export type IdempotencyKey = Selectable<IdempotencyKeysTable>;
