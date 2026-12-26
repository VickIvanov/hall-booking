import { z } from 'zod';

/**
 * Machine-readable error codes. HTTP status in comments. Every error response has the shape
 * `{ error: { code, message, details? } }` (message is human-readable, Russian for user-facing errors).
 */
export const ErrorCode = z.enum([
  'VALIDATION_ERROR', // 400 — zod validation failed; details = zod issues
  'BAD_REQUEST', // 400
  'UNAUTHORIZED', // 401 — missing/invalid session or API key
  'INVALID_SIGNATURE', // 401 — webhook HMAC wrong or timestamp stale (>5 min)
  'OTP_INVALID', // 401 — wrong/expired code
  'FORBIDDEN', // 403
  'NOT_FOUND', // 404 — also for cross-tenant ids
  'CONFLICT', // 409 — generic
  'SLOT_TAKEN', // 409 — overlaps another booking (SQLSTATE 23P01)
  'VERSION_CONFLICT', // 409 — optimistic lock failed; details.current_version
  'INVALID_TRANSITION', // 409 — e.g. cancelling a cancelled booking
  'STALE_EVENT', // 409 — inbound event older than events already applied for every field it sets (stored, no effect)
  'SLUG_TAKEN', // 409 — also a slug another business used before (old public links keep pointing to it)
  'TIMEZONE_HAS_BOOKINGS', // 409 — timezone change would shift future bookings; details.affected_bookings
  'HAS_DEPENDENTS', // 409 — e.g. deleting a hall/location that has bookings/halls
  'OUTSIDE_WORKING_HOURS', // 422
  'INVALID_DURATION', // 422 — below min duration or not a multiple of slot step
  'IN_PAST', // 422
  'HALL_INACTIVE', // 422
  'PROMO_INVALID', // 422 — promo code not applicable; details.reason: PromoProblem (not_found | inactive | not_yet_valid | expired | exhausted)
  'CANCEL_POLICY', // 422 — too late to cancel by client per cancel_policy_hours
  'BOOKING_LIMIT', // 422 — client already holds the maximum of live future bookings in this business
  'IDEMPOTENCY_KEY_REUSED', // 422 — same Idempotency-Key with a different request body
  'IDEMPOTENCY_IN_PROGRESS', // 409 — same key still being processed
  'IN_FLIGHT', // 409 — webhook delivery attempt in progress (manual retry refused)
  'UNPROCESSABLE', // 422 — generic business rule
  'RATE_LIMITED', // 429
  'INTERNAL', // 500
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorBody = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});

export const ErrorResponse = z.object({ error: ErrorBody });
export type ErrorResponse = z.infer<typeof ErrorResponse>;
