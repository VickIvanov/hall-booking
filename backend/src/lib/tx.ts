import type { Db, Trx } from '../db/index';

/**
 * Runs fn in a transaction (commit on success, rollback on throw). Everything that must be atomic with a booking
 * change — the booking row, promo used_count, outbox event — goes through the same trx.
 */
export function withTx<T>(db: Db, fn: (trx: Trx) => Promise<T>): Promise<T> {
  return db.transaction().execute(fn);
}
