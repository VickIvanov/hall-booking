import { z } from 'zod';
import { IsoDateTime, Uuid } from './common';
import { MemberRole } from './auth';
import { AffectedBooking } from './halls';

/** Lowercase latin slug used in the public link /b/<slug>. 3..63 chars. */
export const Slug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/, 'Только латиница, цифры и дефис, от 3 символов');

/** IANA timezone name. Validated against Intl. */
export const TimeZone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'Неизвестный часовой пояс');

export const BusinessDto = z.object({
  id: Uuid,
  name: z.string(),
  slug: z.string(),
  timezone: z.string(),
  currency: z.literal('RUB'),
  cancel_policy_hours: z.number().int(),
  created_at: IsoDateTime,
  /** Current user's role (admin endpoints only). */
  role: MemberRole,
  /** Absolute public booking link, e.g. http://localhost:8080/b/<slug>. */
  public_url: z.string(),
});
export type BusinessDto = z.infer<typeof BusinessDto>;

// POST /api/v1/businesses — creator becomes owner; a default location «Основная локация» is auto-created.
export const CreateBusinessBody = z.object({
  name: z.string().trim().min(1).max(120),
  /** Optional; generated from name (transliterated) and made unique if omitted. */
  slug: Slug.optional(),
  timezone: TimeZone.default('Europe/Moscow'),
});
export type CreateBusinessBody = z.input<typeof CreateBusinessBody>;

// GET /api/v1/businesses → { items: BusinessDto[] } (only businesses where the user is a member)
export const BusinessListResponse = z.object({ items: z.array(BusinessDto) });
export type BusinessListResponse = z.infer<typeof BusinessListResponse>;

// GET /api/v1/businesses/slug-check?slug=... → is it free?
export const SlugCheckQuery = z.object({ slug: z.string() });
export const SlugCheckResponse = z.object({
  slug: z.string(),
  valid: z.boolean(),
  available: z.boolean(),
});
export type SlugCheckResponse = z.infer<typeof SlugCheckResponse>;

// GET /api/v1/businesses/:bid → BusinessDto
// PATCH /api/v1/businesses/:bid (settings) → BusinessDto; slug taken → 409 SLUG_TAKEN
export const UpdateBusinessBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    slug: Slug,
    timezone: TimeZone,
    cancel_policy_hours: z.number().int().min(0).max(720),
    /**
     * Required to change the timezone while future bookings exist: their instants stay, so their local time (working
     * hours, tariffs, calendar position) shifts. Without it such a change → 409 TIMEZONE_HAS_BOOKINGS.
     */
    confirm_timezone_change: z.boolean(),
  })
  .partial();
export type UpdateBusinessBody = z.input<typeof UpdateBusinessBody>;
/**
 * PATCH /api/v1/businesses/:bid → BusinessDto (+ affected_bookings after a confirmed timezone change: future bookings
 * that no longer fit their hall in the new local time — move or cancel them).
 */
export const UpdateBusinessResponse = BusinessDto.extend({
  affected_bookings: z.array(AffectedBooking).optional(),
});
export type UpdateBusinessResponse = z.infer<typeof UpdateBusinessResponse>;

// ── Locations: /api/v1/businesses/:bid/locations[/:id]
export const LocationDto = z.object({
  id: Uuid,
  name: z.string(),
  address: z.string().nullable(),
  halls_count: z.number().int(),
});
export type LocationDto = z.infer<typeof LocationDto>;
export const LocationListResponse = z.object({ items: z.array(LocationDto) });
export type LocationListResponse = z.infer<typeof LocationListResponse>;
export const CreateLocationBody = z.object({
  name: z.string().trim().min(1).max(120),
  address: z.string().trim().max(300).nullable().optional(),
});
export type CreateLocationBody = z.input<typeof CreateLocationBody>;
export const UpdateLocationBody = CreateLocationBody.partial();
export type UpdateLocationBody = z.input<typeof UpdateLocationBody>;
// DELETE location with halls → 409 HAS_DEPENDENTS; deleting the last location → 409 HAS_DEPENDENTS.
