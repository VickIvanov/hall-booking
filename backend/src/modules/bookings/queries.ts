/** Read side of bookings shared by the admin calendar and the external API. */
import type { DbOrTrx } from '../../db/index';
import type { Booking, BookingStatusDb } from '../../db/types';

export interface BookingListFilter {
  /** Bookings overlapping [from, to). */
  from?: Date;
  to?: Date;
  hallId?: string;
  status?: BookingStatusDb;
  includeCancelled?: boolean;
  /** Sync cursor: changed at or after; orders by updated_at. */
  updatedSince?: Date;
  limit?: number;
}

export async function listBookings(
  db: DbOrTrx,
  businessId: string,
  f: BookingListFilter,
): Promise<Booking[]> {
  let q = db.selectFrom('bookings').selectAll().where('business_id', '=', businessId);
  if (f.from) q = q.where('ends_at', '>', f.from);
  if (f.to) q = q.where('starts_at', '<', f.to);
  if (f.hallId) q = q.where('hall_id', '=', f.hallId);
  if (f.status) q = q.where('status', '=', f.status);
  else if (f.includeCancelled === false) q = q.where('status', '<>', 'cancelled');
  if (f.updatedSince) q = q.where('updated_at', '>=', f.updatedSince);
  q = q.orderBy(f.updatedSince ? 'updated_at' : 'starts_at').orderBy('id');
  if (f.limit !== undefined) q = q.limit(f.limit);
  return q.execute();
}
