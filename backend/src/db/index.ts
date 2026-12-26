import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import pg from 'pg';
import type { DB } from './types';

// int8 (bigint, count(*)) → JS number. Safe for our magnitudes (seq ids, counts, sums of kopecks).
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number.parseInt(v, 10));
// numeric → number (used by sums/avg in analytics).
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number.parseFloat(v));

export type Db = Kysely<DB>;
export type Trx = Transaction<DB>;
/** Either the root db or a transaction — accept this in repository-style helpers. */
export type DbOrTrx = Kysely<DB> | Transaction<DB>;

export function createDb(connectionString: string, opts: { max?: number } = {}): Db {
  const pool = new pg.Pool({ connectionString, max: opts.max ?? 10 });
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

export type { DB } from './types';
