import { z } from 'zod';
import { IsoDateTime, PhoneInput, Uuid } from './common';
import { BookingDto, BookingStatus, PaymentStatus } from './bookings';

export const WebhookEventType = z.enum(['booking.created', 'booking.updated', 'booking.cancelled']);
export type WebhookEventType = z.infer<typeof WebhookEventType>;
export const WEBHOOK_EVENT_TYPES = WebhookEventType.options;

/** Source of a change recorded in outbox events (consumers drop their own 'external' echoes). */
export const EventSource = z.enum(['admin', 'client', 'external', 'system']);
export type EventSource = z.infer<typeof EventSource>;

// ── Outbound webhook payload (body of POST to integration endpoint url).
// Headers: X-Webhook-Id (= id, dedupe on it), X-Webhook-Event (= type), X-Webhook-Timestamp (unix seconds),
// X-Webhook-Signature: sha256=<hex HMAC_SHA256(secret, `${timestamp}.${rawBody}`)>
export const BookingSnapshot = BookingDto.omit({ price_breakdown: true });
export type BookingSnapshot = z.infer<typeof BookingSnapshot>;
export const WebhookPayload = z.object({
  id: Uuid,
  type: WebhookEventType,
  occurred_at: IsoDateTime,
  business_id: Uuid,
  source: EventSource,
  data: z.object({
    booking: BookingSnapshot,
    /** booking.updated only: previous values of changed fields. */
    previous: BookingSnapshot.partial().optional(),
  }),
});
export type WebhookPayload = z.infer<typeof WebhookPayload>;

// ── Endpoints: /api/v1/businesses/:bid/integrations/endpoints[/:id]
export const IntegrationEndpointDto = z.object({
  id: Uuid,
  name: z.string(),
  url: z.string(),
  event_types: z.array(WebhookEventType),
  is_active: z.boolean(),
  /** Masked secret, e.g. "whsec_ab12…". */
  secret_preview: z.string(),
  /** Absolute URL external system posts inbound events to: {PUBLIC_API_URL}/api/v1/integrations/inbound/{id} */
  inbound_url: z.string(),
  created_at: IsoDateTime,
  updated_at: IsoDateTime,
});
export type IntegrationEndpointDto = z.infer<typeof IntegrationEndpointDto>;
export const IntegrationEndpointListResponse = z.object({ items: z.array(IntegrationEndpointDto) });
export type IntegrationEndpointListResponse = z.infer<typeof IntegrationEndpointListResponse>;
export const HttpUrl = z.url({ protocol: /^https?$/ });
export const CreateEndpointBody = z.object({
  name: z.string().trim().min(1).max(120),
  url: HttpUrl,
  event_types: z
    .array(WebhookEventType)
    .min(1)
    .default([...WEBHOOK_EVENT_TYPES]),
  is_active: z.boolean().default(true),
});
export type CreateEndpointBody = z.input<typeof CreateEndpointBody>;
export const UpdateEndpointBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    url: HttpUrl,
    event_types: z.array(WebhookEventType).min(1),
    is_active: z.boolean(),
  })
  .partial();
export type UpdateEndpointBody = z.input<typeof UpdateEndpointBody>;
/** POST create → 201 EndpointWithSecret; POST /:id/rotate-secret → EndpointWithSecret; GET /:id/secret → EndpointWithSecret. */
export const EndpointWithSecretDto = IntegrationEndpointDto.extend({ secret: z.string() });
export type EndpointWithSecretDto = z.infer<typeof EndpointWithSecretDto>;
// DELETE /:id → 204

// ── Deliveries log: GET /api/v1/businesses/:bid/integrations/deliveries?endpoint_id&status&booking_id&limit&before
export const DeliveryStatus = z.enum(['pending', 'failed', 'delivered', 'dead']);
export type DeliveryStatus = z.infer<typeof DeliveryStatus>;
export const DeliveryListQuery = z.object({
  endpoint_id: Uuid.optional(),
  status: DeliveryStatus.optional(),
  booking_id: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Cursor: created_at of the last item of the previous page (newest first). */
  before: IsoDateTime.optional(),
});
export type DeliveryListQuery = z.input<typeof DeliveryListQuery>;
export const WebhookDeliveryDto = z.object({
  id: Uuid,
  endpoint_id: Uuid,
  endpoint_name: z.string(),
  event_id: Uuid,
  event_type: WebhookEventType,
  booking_id: Uuid,
  status: DeliveryStatus,
  /** Attempts of the current run (the retry budget; a manual retry starts a new run at 0). */
  attempts: z.number().int(),
  /** Every attempt ever made, across manual retries. */
  total_attempts: z.number().int(),
  /** How many times the delivery was re-queued manually. */
  manual_retries: z.number().int(),
  next_attempt_at: IsoDateTime.nullable(),
  last_attempt_at: IsoDateTime.nullable(),
  last_status_code: z.number().int().nullable(),
  last_error: z.string().nullable(),
  delivered_at: IsoDateTime.nullable(),
  created_at: IsoDateTime,
});
export type WebhookDeliveryDto = z.infer<typeof WebhookDeliveryDto>;
export const DeliveryListResponse = z.object({ items: z.array(WebhookDeliveryDto) });
export type DeliveryListResponse = z.infer<typeof DeliveryListResponse>;
// GET /deliveries/:id → WebhookDeliveryDetailDto (includes the payload that is/was sent)
export const WebhookDeliveryDetailDto = WebhookDeliveryDto.extend({ payload: WebhookPayload });
export type WebhookDeliveryDetailDto = z.infer<typeof WebhookDeliveryDetailDto>;
// POST /deliveries/:id/retry → WebhookDeliveryDto (status → pending, next_attempt_at = now, a new attempt budget:
// attempts = 0, manual_retries + 1; total_attempts and the last response / error are kept; sent with
// X-Webhook-Replay: 1; delivered → 409 INVALID_TRANSITION; attempt in flight → 409 IN_FLIGHT)

// ── Inbound: POST /api/v1/integrations/inbound/:endpointId  (no session; HMAC-signed with endpoint secret,
// same headers as outbound). Bad signature / stale timestamp (> 5 min) → 401 INVALID_SIGNATURE.
// Duplicate (endpoint_id, event_id) → replays the stored status+body, no second effect.
export const InboundEventType = z.enum(['booking.status_changed', 'booking.cancelled']);
export type InboundEventType = z.infer<typeof InboundEventType>;
export const InboundEventBody = z
  .object({
    event_id: z.string().min(1).max(200),
    type: InboundEventType,
    booking_id: Uuid.optional(),
    external_ref: z.string().min(1).max(200).optional(),
    /** booking.status_changed: target status. */
    status: BookingStatus.optional(),
    /** Optional payment status change carried with status_changed. */
    payment_status: PaymentStatus.optional(),
    reason: z.string().max(500).optional(),
    /** When the change happened in the external system; at most 5 minutes ahead of our clock (else 400). */
    occurred_at: IsoDateTime,
  })
  .refine((b) => b.booking_id != null || b.external_ref != null, {
    message: 'Нужен booking_id или external_ref',
    path: ['booking_id'],
  })
  .refine((b) => b.type !== 'booking.status_changed' || b.status != null || b.payment_status != null, {
    message: 'Для booking.status_changed нужен status или payment_status',
    path: ['status'],
  });
export type InboundEventBody = z.input<typeof InboundEventBody>;
export const InboundEventParams = z.object({ endpointId: Uuid });
/** 200 result. Errors (404 unknown booking, 409 invalid transition) use the standard error shape and are stored too. */
export const InboundResultDto = z.object({
  event_id: z.string(),
  /**
   * applied = state changed; noop = already in target state. Out-of-order delivery is resolved per field and per
   * endpoint: a field (status / payment_status) that a newer accepted event of the same endpoint already set is
   * skipped (listed in stale_fields) and the rest is applied; when every field is stale the event is answered
   * 409 STALE_EVENT (stored, no effect). 'stale' only appears in results stored by older versions.
   */
  result: z.enum(['applied', 'noop', 'stale']),
  booking_id: Uuid,
  status: BookingStatus,
  payment_status: PaymentStatus,
  stale_fields: z.array(z.enum(['status', 'payment_status'])).optional(),
});
export type InboundResultDto = z.infer<typeof InboundResultDto>;
// GET /api/v1/businesses/:bid/integrations/inbound-events?endpoint_id&limit → { items: InboundEventDto[] }
export const InboundEventDto = z.object({
  id: Uuid,
  endpoint_id: Uuid,
  event_id: z.string(),
  type: z.string(),
  booking_id: Uuid.nullable(),
  result_status: z.number().int(),
  result_body: z.unknown(),
  payload: z.unknown(),
  received_at: IsoDateTime,
  /** Repeats of this event id answered with the stored result (no second effect); 0 = received once. */
  duplicate_count: z.number().int(),
  last_duplicate_at: IsoDateTime.nullable(),
});
export type InboundEventDto = z.infer<typeof InboundEventDto>;
export const InboundEventListQuery = z.object({
  endpoint_id: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const InboundEventListResponse = z.object({ items: z.array(InboundEventDto) });
export type InboundEventListResponse = z.infer<typeof InboundEventListResponse>;

// ── API keys: /api/v1/businesses/:bid/integrations/api-keys
export const ApiKeyDto = z.object({
  id: Uuid,
  name: z.string(),
  /** First chars of the key for display, e.g. "hbk_3f9a". */
  key_prefix: z.string(),
  created_at: IsoDateTime,
  last_used_at: IsoDateTime.nullable(),
  revoked_at: IsoDateTime.nullable(),
});
export type ApiKeyDto = z.infer<typeof ApiKeyDto>;
export const ApiKeyListResponse = z.object({ items: z.array(ApiKeyDto) });
export type ApiKeyListResponse = z.infer<typeof ApiKeyListResponse>;
export const CreateApiKeyBody = z.object({ name: z.string().trim().min(1).max(120) });
export type CreateApiKeyBody = z.input<typeof CreateApiKeyBody>;
/** POST → 201; `key` is shown only once (only sha256 is stored). */
export const CreateApiKeyResponse = z.object({ api_key: ApiKeyDto, key: z.string() });
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponse>;
// POST /api-keys/:id/revoke → ApiKeyDto

// ── External REST API (auth: header `X-Api-Key: hbk_...`; scoped to the key's business)
// GET   /api/v1/external/bookings?from&to[&hall_id][&status] → ExternalBookingListResponse (by starts_at)
//       Sync (change feed): ?updated_since=ISO for the first page, then ?cursor=<next_cursor> — returns every
//       booking changed after the cursor in commit-safe order; keep the last next_cursor and poll with it.
// GET   /api/v1/external/bookings/:id → BookingDto
// POST  /api/v1/external/bookings → 201 BookingDto (source='external')
// PATCH /api/v1/external/bookings/:id → BookingDto. version (or If-Match) is required for hall / time / status /
// cancel changes (400 without it, 409 VERSION_CONFLICT when stale); payment_status, external_ref and comment alone
// may be sent without it.
// Mutating requests honor `Idempotency-Key` header (24h): same key+same body → stored response replayed;
// same key + different body → 422 IDEMPOTENCY_KEY_REUSED; still in flight → 409 IDEMPOTENCY_IN_PROGRESS.
export const ExternalBookingListQuery = z.object({
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
  hall_id: Uuid.optional(),
  status: BookingStatus.optional(),
  /** Change feed, first page: bookings changed at or after this time (ordered by change, not by start). */
  updated_since: IsoDateTime.optional(),
  /** Change feed: continue after next_cursor of the previous page. */
  cursor: z
    .string()
    .regex(/^\d{1,20}-\d{1,20}$/, 'Некорректный cursor')
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type ExternalBookingListQuery = z.input<typeof ExternalBookingListQuery>;
export const ExternalBookingListResponse = z.object({
  items: z.array(BookingDto),
  /**
   * Change feed (updated_since / cursor requests): position after the last returned item — pass it as `cursor` in the
   * next call (unchanged when nothing new). null for plain range listings.
   */
  next_cursor: z.string().nullable(),
});
export type ExternalBookingListResponse = z.infer<typeof ExternalBookingListResponse>;
export const ExternalCreateBookingBody = z.object({
  hall_id: Uuid,
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  client_name: z.string().trim().min(1).max(120),
  client_phone: PhoneInput,
  external_ref: z.string().trim().min(1).max(200).optional(),
  comment: z.string().trim().max(1000).nullable().optional(),
  status: z.enum(['pending', 'confirmed']).default('confirmed'),
});
export type ExternalCreateBookingBody = z.input<typeof ExternalCreateBookingBody>;
export const ExternalUpdateBookingBody = z.object({
  version: z.number().int().positive().optional(),
  status: BookingStatus.optional(),
  payment_status: PaymentStatus.optional(),
  external_ref: z.string().trim().min(1).max(200).nullable().optional(),
  comment: z.string().trim().max(1000).nullable().optional(),
  hall_id: Uuid.optional(),
  starts_at: IsoDateTime.optional(),
  ends_at: IsoDateTime.optional(),
  cancel_reason: z.string().trim().max(500).optional(),
});
export type ExternalUpdateBookingBody = z.input<typeof ExternalUpdateBookingBody>;
export const ExternalBookingParams = z.object({ id: Uuid });
