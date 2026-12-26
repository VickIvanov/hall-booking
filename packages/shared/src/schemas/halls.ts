import { z } from 'zod';
import { IsoDateTime, LocalTime, LocalTimeEnd, Money, PriceInput, Uuid, Weekday } from './common';

/** One open interval of a hall on an ISO weekday, local time. closes_at may be "24:00". */
export const WorkingHoursInterval = z
  .object({
    weekday: Weekday,
    opens_at: LocalTime,
    closes_at: LocalTimeEnd,
  })
  .refine((i) => i.closes_at > i.opens_at, {
    message: 'Время закрытия должно быть позже открытия',
    path: ['closes_at'],
  });
export type WorkingHoursInterval = z.infer<typeof WorkingHoursInterval>;

/** Intervals sorted by weekday, opens_at; no overlaps within a weekday (server validates → 400). */
export const WorkingHours = z.array(WorkingHoursInterval).max(7 * 8);

export const SlotStep = z.union([
  z.literal(5),
  z.literal(10),
  z.literal(15),
  z.literal(20),
  z.literal(30),
  z.literal(60),
]);

export const HallDto = z.object({
  id: Uuid,
  location_id: Uuid,
  name: z.string(),
  description: z.string().nullable(),
  capacity: z.number().int().nullable(),
  area_m2: z.number().nullable(),
  /** Fallback price (kopecks/hour) when no price rule matches. */
  base_price_per_hour: Money,
  min_duration_min: z.number().int(),
  slot_step_min: z.number().int(),
  is_active: z.boolean(),
  sort_order: z.number().int(),
  working_hours: WorkingHours,
});
export type HallDto = z.infer<typeof HallDto>;

// GET /api/v1/businesses/:bid/halls?include_inactive=true → { items } ordered by sort_order, name
export const HallListQuery = z.object({
  include_inactive: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  location_id: Uuid.optional(),
});
export const HallListResponse = z.object({ items: z.array(HallDto) });
export type HallListResponse = z.infer<typeof HallListResponse>;

// POST /api/v1/businesses/:bid/halls → HallDto
export const CreateHallBody = z.object({
  name: z.string().trim().min(1).max(120),
  /** Defaults to the business's first location. Must belong to the business (else 404). */
  location_id: Uuid.optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  capacity: z.number().int().positive().nullable().optional(),
  area_m2: z.number().positive().nullable().optional(),
  base_price_per_hour: PriceInput.default(0),
  min_duration_min: z.number().int().min(5).max(1440).default(60),
  slot_step_min: SlotStep.default(30),
  is_active: z.boolean().default(true),
  /** Position in the list; omitted → after every existing hall of the business (max + 1, or 0 for the first). */
  sort_order: z.number().int().optional(),
  /** Optional initial working hours (same semantics as PUT working-hours). */
  working_hours: WorkingHours.optional(),
});
export type CreateHallBody = z.input<typeof CreateHallBody>;

// GET /api/v1/businesses/:bid/halls/:id → HallDto
// PATCH /api/v1/businesses/:bid/halls/:id → HallDto
export const UpdateHallBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    location_id: Uuid,
    description: z.string().trim().max(2000).nullable(),
    capacity: z.number().int().positive().nullable(),
    area_m2: z.number().positive().nullable(),
    base_price_per_hour: PriceInput,
    min_duration_min: z.number().int().min(5).max(1440),
    slot_step_min: SlotStep,
    is_active: z.boolean(),
    sort_order: z.number().int(),
  })
  .partial();
export type UpdateHallBody = z.input<typeof UpdateHallBody>;
/**
 * A future live booking that no longer fits the hall after a change of its working hours, slot step, minimum
 * duration or activity. It stays valid (nothing is cancelled automatically) — the admin should move or cancel it.
 */
export const AffectedBooking = z.object({
  id: Uuid,
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  client_name: z.string(),
  /**
   * Which rule it breaks now: OUTSIDE_WORKING_HOURS | INVALID_DURATION | HALL_INACTIVE; LOCAL_TIME_SHIFT in a
   * TIMEZONE_HAS_BOOKINGS conflict for a booking that still fits but moves on the local clock.
   */
  code: z.string(),
  message: z.string(),
});
export type AffectedBooking = z.infer<typeof AffectedBooking>;
// PATCH /api/v1/businesses/:bid/halls/:id → UpdateHallResponse (HallDto + affected_bookings, empty when none)
export const UpdateHallResponse = HallDto.extend({ affected_bookings: z.array(AffectedBooking).optional() });
export type UpdateHallResponse = z.infer<typeof UpdateHallResponse>;
// DELETE /api/v1/businesses/:bid/halls/:id → 204; hall with bookings → 409 HAS_DEPENDENTS (deactivate instead)

// PUT /api/v1/businesses/:bid/halls/:id/working-hours  (replace all) → WorkingHoursResponse
export const PutWorkingHoursBody = z.object({ intervals: WorkingHours });
export type PutWorkingHoursBody = z.input<typeof PutWorkingHoursBody>;
export const WorkingHoursResponse = z.object({
  hall_id: Uuid,
  intervals: WorkingHours,
  /** Future bookings outside the new hours (see AffectedBooking); always present in PUT responses. */
  affected_bookings: z.array(AffectedBooking).optional(),
});
export type WorkingHoursResponse = z.infer<typeof WorkingHoursResponse>;
