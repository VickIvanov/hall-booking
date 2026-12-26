import type { BookingDto, BookingSnapshot } from '@hb/shared';
import type { Booking } from '../../db/types';
import { toIso } from '../../lib/mappers';

/** Cancelled but still paid: the collected money has to be returned. */
export function isRefundDue(row: Pick<Booking, 'status' | 'payment_status'>): boolean {
  return row.status === 'cancelled' && row.payment_status === 'paid';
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
    refund_due: isRefundDue(row),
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
