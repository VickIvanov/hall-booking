import { z } from 'zod';
import { IsoDateTime, LocalDate, Money, PhoneInput, Uuid } from './common';
import { PriceBreakdown } from './pricing';

export const BookingStatus = z.enum(['pending', 'confirmed', 'cancelled']);
export type BookingStatus = z.infer<typeof BookingStatus>;
export const PaymentStatus = z.enum(['unpaid', 'paid', 'refunded']);
export type PaymentStatus = z.infer<typeof PaymentStatus>;
/** Who created / changed a booking. */
export const BookingSource = z.enum(['admin', 'client', 'external']);
export type BookingSource = z.infer<typeof BookingSource>;
export const CancelledBy = z.enum(['admin', 'client', 'external', 'system']);
export type CancelledBy = z.infer<typeof CancelledBy>;

/** Full booking (admin + external API). Times are UTC ISO; local rendering uses business timezone. */
export const BookingDto = z.object({
  id: Uuid,
  business_id: Uuid,
  hall_id: Uuid,
  client_user_id: Uuid.nullable(),
  client_name: z.string(),
  client_phone: z.string(),
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  status: BookingStatus,
  payment_status: PaymentStatus,
  total_price: Money,
  price_breakdown: PriceBreakdown,
  promo_code_id: Uuid.nullable(),
  source: BookingSource,
  external_ref: z.string().nullable(),
  series_id: Uuid.nullable(),
  comment: z.string().nullable(),
  /** Optimistic lock: pass back in PATCH (body.version or If-Match header). */
  version: z.number().int(),
  cancelled_at: IsoDateTime.nullable(),
  cancel_reason: z.string().nullable(),
  cancelled_by: CancelledBy.nullable(),
  /**
   * Cancelled while paid: the money was collected and must be returned (set payment_status = refunded once done).
   * Always present in responses.
   */
  refund_due: z.boolean().optional(),
  created_at: IsoDateTime,
  updated_at: IsoDateTime,
});
export type BookingDto = z.infer<typeof BookingDto>;

// GET /api/v1/businesses/:bid/bookings?from=ISO&to=ISO[&hall_id][&include_cancelled=true]
// Returns bookings overlapping [from, to). Cancelled excluded unless include_cancelled.
export const BookingListQuery = z.object({
  from: IsoDateTime,
  to: IsoDateTime,
  hall_id: Uuid.optional(),
  include_cancelled: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  /** Only cancelled bookings that are still paid (refunds to make); implies include_cancelled. */
  refund_due: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});
export type BookingListQuery = z.input<typeof BookingListQuery>;
export const BookingListResponse = z.object({ items: z.array(BookingDto) });
export type BookingListResponse = z.infer<typeof BookingListResponse>;

// POST /api/v1/businesses/:bid/bookings → 201 BookingDto
// Validations: hall active (422 HALL_INACTIVE), inside working hours (422 OUTSIDE_WORKING_HOURS),
// duration >= min and multiple of slot step (422 INVALID_DURATION), starts in the future (422 IN_PAST),
// overlap → 409 SLOT_TAKEN. Price computed server-side and stored.
export const AdminCreateBookingBody = z.object({
  hall_id: Uuid,
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  client_name: z.string().trim().min(1).max(120),
  client_phone: PhoneInput,
  comment: z.string().trim().max(1000).nullable().optional(),
  promo_code: z.string().trim().max(32).optional(),
  status: z.enum(['pending', 'confirmed']).default('confirmed'),
  payment_status: PaymentStatus.default('unpaid'),
});
export type AdminCreateBookingBody = z.input<typeof AdminCreateBookingBody>;

// PATCH /api/v1/businesses/:bid/bookings/:id → BookingDto
// Move (hall/time) and/or edit. version required (body) or If-Match: "<version>" header; mismatch → 409 VERSION_CONFLICT.
// Moving re-validates and re-prices (promo of the booking is kept). Cancelled bookings → 409 INVALID_TRANSITION.
export const AdminUpdateBookingBody = z.object({
  version: z.number().int().positive().optional(),
  hall_id: Uuid.optional(),
  starts_at: IsoDateTime.optional(),
  ends_at: IsoDateTime.optional(),
  client_name: z.string().trim().min(1).max(120).optional(),
  client_phone: PhoneInput.optional(),
  comment: z.string().trim().max(1000).nullable().optional(),
  status: z.enum(['pending', 'confirmed']).optional(),
});
export type AdminUpdateBookingBody = z.input<typeof AdminUpdateBookingBody>;
/**
 * PATCH response: the booking plus, when the move changed the price, what it was before — a booking that is already
 * paid keeps payment_status 'paid', so the UI should tell the admin about the difference (surcharge / refund).
 */
export const AdminUpdateBookingResponse = BookingDto.extend({
  price_change: z
    .object({
      previous_total: Money,
      new_total: Money,
      /** Booking was paid before the change: new_total − previous_total is to be collected (> 0) or refunded. */
      paid: z.boolean(),
    })
    .optional(),
});
export type AdminUpdateBookingResponse = z.infer<typeof AdminUpdateBookingResponse>;

// POST /api/v1/businesses/:bid/bookings/:id/cancel → BookingDto (frees the slot)
export const CancelBookingBody = z.object({
  reason: z.string().trim().max(500).optional(),
  version: z.number().int().positive().optional(),
});
export type CancelBookingBody = z.input<typeof CancelBookingBody>;

// PATCH /api/v1/businesses/:bid/bookings/:id/payment-status → BookingDto
export const UpdatePaymentStatusBody = z.object({
  payment_status: PaymentStatus,
  version: z.number().int().positive().optional(),
});
export type UpdatePaymentStatusBody = z.input<typeof UpdatePaymentStatusBody>;

// ── Regular bookings (series): POST /api/v1/businesses/:bid/series
export const CreateSeriesBody = z.object({
  hall_id: Uuid,
  /** First occurrence start (UTC ISO). Next ones keep the same LOCAL wall-clock time every interval_weeks. */
  first_starts_at: IsoDateTime,
  duration_min: z.number().int().positive().max(1440),
  count: z.number().int().min(2).max(52),
  interval_weeks: z.number().int().min(1).max(4).default(1),
  client_name: z.string().trim().min(1).max(120),
  client_phone: PhoneInput,
  comment: z.string().trim().max(1000).nullable().optional(),
  /** true: create nothing if any occurrence conflicts. false: create the free ones, report conflicts. */
  all_or_nothing: z.boolean().default(false),
});
export type CreateSeriesBody = z.input<typeof CreateSeriesBody>;
export const SeriesConflict = z.object({
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  /** SLOT_TAKEN | OUTSIDE_WORKING_HOURS | IN_PAST | ... */
  code: z.string(),
  message: z.string(),
});
export type SeriesConflict = z.infer<typeof SeriesConflict>;
// 201 when at least one created (or none needed); with all_or_nothing and conflicts → 409 with this same body in error.details
export const CreateSeriesResponse = z.object({
  series_id: Uuid.nullable(),
  created: z.array(BookingDto),
  conflicts: z.array(SeriesConflict),
});
export type CreateSeriesResponse = z.infer<typeof CreateSeriesResponse>;
// GET /api/v1/businesses/:bid/series/:id → { id, hall_id, client_name, client_phone, rule, bookings }
export const SeriesDto = z.object({
  id: Uuid,
  hall_id: Uuid,
  client_name: z.string(),
  client_phone: z.string(),
  rule: z.object({
    first_starts_at: IsoDateTime,
    duration_min: z.number().int(),
    count: z.number().int(),
    interval_weeks: z.number().int(),
  }),
  comment: z.string().nullable(),
  created_at: IsoDateTime,
  bookings: z.array(BookingDto),
});
export type SeriesDto = z.infer<typeof SeriesDto>;
// POST /api/v1/businesses/:bid/series/:id/cancel → cancels future non-cancelled bookings of the series
export const CancelSeriesBody = z.object({ reason: z.string().trim().max(500).optional() });
export type CancelSeriesBody = z.input<typeof CancelSeriesBody>;
export const CancelSeriesResponse = z.object({ cancelled: z.array(BookingDto) });
export type CancelSeriesResponse = z.infer<typeof CancelSeriesResponse>;

// ── Availability: GET /api/v1/public/:slug/availability?date=YYYY-MM-DD[&hall_id]
//                 GET /api/v1/businesses/:bid/availability?date=YYYY-MM-DD[&hall_id] (same shape)
export const AvailabilityQuery = z.object({ date: LocalDate, hall_id: Uuid.optional() });
export type AvailabilityQuery = z.input<typeof AvailabilityQuery>;
export const TimeInterval = z.object({ starts_at: IsoDateTime, ends_at: IsoDateTime });
export type TimeInterval = z.infer<typeof TimeInterval>;
export const AvailabilitySlot = z.object({
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  /** Free, inside working hours, and not in the past. */
  available: z.boolean(),
  /** Effective hourly rate at this slot (rule or base price). */
  price_per_hour: Money,
});
export type AvailabilitySlot = z.infer<typeof AvailabilitySlot>;
export const HallAvailability = z.object({
  hall_id: Uuid,
  /** Working-hours intervals for that local date (UTC ISO). Empty = closed. */
  open: z.array(TimeInterval),
  /** Busy intervals (non-cancelled bookings). No client data in public responses. */
  busy: z.array(TimeInterval),
  /** Grid of slot_step_min slots covering open intervals. */
  slots: z.array(AvailabilitySlot),
});
export type HallAvailability = z.infer<typeof HallAvailability>;
export const AvailabilityResponse = z.object({
  date: LocalDate,
  timezone: z.string(),
  halls: z.array(HallAvailability),
});
export type AvailabilityResponse = z.infer<typeof AvailabilityResponse>;
