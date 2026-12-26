/**
 * One rule for ids used as list FILTERS (?hall_id=, ?endpoint_id=, …): an id that is unknown or belongs to another
 * tenant → 404 NOT_FOUND, exactly like the same id in a path. Never "200 with an empty list" for one endpoint and
 * 404 for another, so callers (and future modules) get one contract.
 */
import type { DbOrTrx } from '../db/index';
import { errors } from './errors';

const MESSAGES = {
  halls: 'Зал не найден',
  locations: 'Локация не найдена',
  integration_endpoints: 'Интеграция не найдена',
  bookings: 'Бронирование не найдено',
} as const;

export type OwnedTable = keyof typeof MESSAGES;

/** No-op for undefined; otherwise 404 unless the row exists in the business. */
export async function assertOwnedId(
  db: DbOrTrx,
  table: OwnedTable,
  businessId: string,
  id: string | undefined,
): Promise<void> {
  if (id === undefined) return;
  const row = await db
    .selectFrom(table)
    .select('id')
    .where('id', '=', id)
    .where('business_id', '=', businessId)
    .executeTakeFirst();
  if (!row) throw errors.notFound(MESSAGES[table]);
}
