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

export type DatabaseSslMode = 'auto' | 'require' | 'no-verify' | 'disable';

/** Connection settings for node-postgres: the URL plus an explicit `ssl` when the mode asks for one. */
export interface PgConnection {
  connectionString: string;
  ssl?: boolean | { rejectUnauthorized: boolean };
}

/**
 * Resolves DATABASE_SSL against DATABASE_URL (node-postgres lets an sslmode in the URL override `ssl`, so explicit modes
 * drop it from the URL):
 *  - auto: the URL as is; a Render external host (*.render.com) without sslmode gets verified TLS, which it requires.
 *    Render's internal URL (host dpg-…-a, private network) stays plain TCP;
 *  - require: verified TLS; no-verify: TLS without certificate verification; disable: plain TCP.
 */
export function pgConnection(connectionString: string, mode: DatabaseSslMode = 'auto'): PgConnection {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return { connectionString }; // not a URL (e.g. key=value form): leave it to node-postgres
  }
  if (mode === 'auto') {
    const external = url.hostname.toLowerCase().endsWith('.render.com');
    return external && !url.searchParams.has('sslmode') && !url.searchParams.has('ssl')
      ? { connectionString, ssl: { rejectUnauthorized: true } }
      : { connectionString };
  }
  for (const p of ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey']) url.searchParams.delete(p);
  const ssl = mode === 'disable' ? false : { rejectUnauthorized: mode === 'require' };
  return { connectionString: url.toString(), ssl };
}

export interface CreateDbOptions {
  max?: number;
  /** DATABASE_SSL (see pgConnection); default 'auto'. */
  ssl?: DatabaseSslMode;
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
    ...pgConnection(connectionString, opts.ssl),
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
