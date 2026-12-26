import type { BookingDto, BookingSnapshot } from '@hb/shared';
import type { Booking } from '../db/types';

/** Date → ISO UTC string ("...Z"); null-safe. Use for every timestamptz going into a DTO. */
export function toIso(value: Date): string;
export function toIso(value: Date | null): string | null;
export function toIso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

export function toBookingDto(row: Booking): BookingDto {
  return {
    id: row.id,
    business_id: row.business_id,
    hall_id: row.hall_id,
    client_user_id: row.client_user_id,
    client_name: row.client_name,
    client_phone: row.client_phone,
    starts_at: toIso(row.starts_at),
    ends_at: toIso(row.ends_at),
    status: row.status,
    payment_status: row.payment_status,
    total_price: row.total_price,
    price_breakdown: row.price_breakdown,
    promo_code_id: row.promo_code_id,
    source: row.source,
    external_ref: row.external_ref,
    series_id: row.series_id,
    comment: row.comment,
    version: row.version,
    cancelled_at: toIso(row.cancelled_at),
    cancel_reason: row.cancel_reason,
    cancelled_by: row.cancelled_by,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

/** Webhook snapshot = BookingDto without price_breakdown. */
export function toBookingSnapshot(row: Booking): BookingSnapshot {
  const { price_breakdown: _omit, ...rest } = toBookingDto(row);
  void _omit;
  return rest;
}
