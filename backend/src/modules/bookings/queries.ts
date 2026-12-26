/** Read side of bookings shared by the admin calendar and the external API. */
import { sql } from 'kysely';
import type { DbOrTrx } from '../../db/index';
import type { Booking, BookingStatusDb } from '../../db/types';

export interface BookingListFilter {
  /** Bookings overlapping [from, to). */
  from?: Date;
  to?: Date;
  hallId?: string;
  status?: BookingStatusDb;
  includeCancelled?: boolean;
  /** Only cancelled bookings still marked paid (refunds to make). */
  refundDue?: boolean;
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
  else if (f.includeCancelled === false && !f.refundDue) q = q.where('status', '<>', 'cancelled');
  if (f.refundDue) q = q.where('status', '=', 'cancelled').where('payment_status', '=', 'paid');
  q = q.orderBy('starts_at').orderBy('id');
  if (f.limit !== undefined) q = q.limit(f.limit);
  return q.execute();
}

/** Position in the change feed: (writing transaction id, change sequence) of the last row a consumer has seen. */
export interface ChangeCursor {
  xid: string;
  seq: string;
}

export function encodeCursor(c: ChangeCursor): string {
  return `${c.xid}-${c.seq}`;
}

/** null when malformed. */
export function decodeCursor(raw: string): ChangeCursor | null {
  const m = /^(\d{1,20})-(\d{1,20})$/.exec(raw);
  return m ? { xid: m[1]!, seq: m[2]! } : null;
}

export interface ChangeFeedFilter extends Omit<BookingListFilter, 'includeCancelled' | 'refundDue'> {
  /** Continue after this position (from a previous page's next_cursor). */
  after?: ChangeCursor;
  /** First page of a sync: only rows changed at or after this time. */
  updatedSince?: Date;
  limit: number;
}

/**
 * Change feed for integrations (GET /external/bookings?cursor=…): every booking whose latest write is after the
 * cursor, ordered by (change_xid, change_seq). Only writes of transactions older than the oldest transaction still
 * running are returned (pg_snapshot_xmin), so a transaction that commits late can never appear behind a cursor a
 * consumer already holds — it is returned on a later poll instead — and rows written by one transaction (a series)
 * have distinct change_seq, so paging through them with a small limit never repeats or skips.
 */
export async function listBookingChanges(
  db: DbOrTrx,
  businessId: string,
  f: ChangeFeedFilter,
): Promise<{ rows: Booking[]; next: ChangeCursor | null }> {
  let q = db
    .selectFrom('bookings')
    .selectAll()
    .where('business_id', '=', businessId)
    .where(sql<boolean>`change_xid < pg_snapshot_xmin(pg_current_snapshot())`);
  if (f.after)
    q = q.where(sql<boolean>`(change_xid, change_seq) > (${f.after.xid}::xid8, ${f.after.seq}::bigint)`);
  if (f.updatedSince) q = q.where('updated_at', '>=', f.updatedSince);
  if (f.from) q = q.where('ends_at', '>', f.from);
  if (f.to) q = q.where('starts_at', '<', f.to);
  if (f.hallId) q = q.where('hall_id', '=', f.hallId);
  if (f.status) q = q.where('status', '=', f.status);
  const rows = await q.orderBy('change_xid').orderBy('change_seq').limit(f.limit).execute();
  const last = rows.at(-1);
  return {
    rows,
    next: last ? { xid: String(last.change_xid), seq: String(last.change_seq) } : (f.after ?? null),
  };
}
