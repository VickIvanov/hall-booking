import { z } from 'zod';
import { IsoDateTime, Money, Uuid } from './common';
import { WorkingHours } from './halls';
import { BookingStatus, PaymentStatus } from './bookings';

// GET /api/v1/public/:slug → PublicBusinessDto (unknown slug → 404). Only active halls.
export const PublicHallDto = z.object({
  id: Uuid,
  location_id: Uuid,
  name: z.string(),
  description: z.string().nullable(),
  capacity: z.number().int().nullable(),
  area_m2: z.number().nullable(),
  base_price_per_hour: Money,
  min_duration_min: z.number().int(),
  slot_step_min: z.number().int(),
  working_hours: WorkingHours,
});
export type PublicHallDto = z.infer<typeof PublicHallDto>;
export const PublicBusinessDto = z.object({
  id: Uuid,
  name: z.string(),
  slug: z.string(),
  timezone: z.string(),
  currency: z.literal('RUB'),
  cancel_policy_hours: z.number().int(),
  locations: z.array(z.object({ id: Uuid, name: z.string(), address: z.string().nullable() })),
  halls: z.array(PublicHallDto),
});
export type PublicBusinessDto = z.infer<typeof PublicBusinessDto>;

// POST /api/v1/public/:slug/bookings (requires session) → 201 MyBookingDto
// Creates a CONFIRMED booking with source='client'; client_name/phone taken from the user
// (client_name from body is saved as the user's name if they have none). Same validations as admin create.
export const ClientCreateBookingBody = z.object({
  hall_id: Uuid,
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  client_name: z.string().trim().min(1).max(120).optional(),
  comment: z.string().trim().max(1000).nullable().optional(),
  promo_code: z.string().trim().max(32).optional(),
});
export type ClientCreateBookingBody = z.input<typeof ClientCreateBookingBody>;

// ── Client cabinet (all businesses): GET /api/v1/me/bookings?scope=upcoming|past|all (default all)
export const MyBookingsQuery = z.object({ scope: z.enum(['upcoming', 'past', 'all']).default('all') });
export type MyBookingsQuery = z.input<typeof MyBookingsQuery>;
export const MyBookingDto = z.object({
  id: Uuid,
  business: z.object({ id: Uuid, name: z.string(), slug: z.string(), timezone: z.string() }),
  hall: z.object({ id: Uuid, name: z.string() }),
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  status: BookingStatus,
  payment_status: PaymentStatus,
  total_price: Money,
  comment: z.string().nullable(),
  /** Can the client cancel right now (not cancelled, not started, before cancel deadline). */
  can_cancel: z.boolean(),
  /** starts_at - cancel_policy_hours; null when already cancelled. */
  cancel_deadline: IsoDateTime.nullable(),
  cancelled_at: IsoDateTime.nullable(),
  /** Cancelled while paid: the studio owes the client a refund (always present in responses). */
  refund_due: z.boolean().optional(),
  created_at: IsoDateTime,
});
export type MyBookingDto = z.infer<typeof MyBookingDto>;
export const MyBookingsResponse = z.object({ items: z.array(MyBookingDto) });
export type MyBookingsResponse = z.infer<typeof MyBookingsResponse>;

// POST /api/v1/me/bookings/:id/cancel → MyBookingDto
// Only own bookings (others → 404); too late → 422 CANCEL_POLICY; already cancelled → 409 INVALID_TRANSITION.
export const MyCancelBody = z.object({ reason: z.string().trim().max(500).optional() });
export type MyCancelBody = z.input<typeof MyCancelBody>;
export const MyBookingParams = z.object({ id: Uuid });
