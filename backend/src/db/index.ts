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

/** Server-side session limits of every pooled connection (0 = off). */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_IN_TX_TIMEOUT_MS = 60_000;

export interface CreateDbOptions {
  max?: number;
  /**
   * Bound on one statement. Also bounds how long a stuck query can hold locks or the cluster-wide xmin that the
   * external change feed waits for (bookings/queries.ts).
   */
  statementTimeoutMs?: number;
  /** Ends a session left idle inside an open transaction (a leak would otherwise stall the change feed forever). */
  idleInTransactionTimeoutMs?: number;
  /** Errors of idle pooled clients (connection killed by a DB restart / failover / proxy); default: ignored. */
  onIdleError?: (err: Error) => void;
}

export function createDb(connectionString: string, opts: CreateDbOptions = {}): Db {
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    statement_timeout: opts.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: opts.idleInTransactionTimeoutMs ?? DEFAULT_IDLE_IN_TX_TIMEOUT_MS,
  });
  // node-postgres emits 'error' on the pool when an IDLE client's connection dies; an unhandled 'error' event would
  // crash the process (API and worker alike). The pool has already discarded that client — the next query opens a
  // new connection — so reporting is all there is to do.
  pool.on('error', (err) => opts.onIdleError?.(err));
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

export type { DB } from './types';
