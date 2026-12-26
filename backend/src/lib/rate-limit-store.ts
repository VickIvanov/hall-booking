/**
 * Postgres store for @fastify/rate-limit: fixed-window counters in the (unlogged) rate_limits table, so every API
 * replica shares the same buckets — an in-memory store would give each process its own allowance and limits would
 * weaken as the service scales out. One upsert per rate-limited request.
 */
import type { FastifyRateLimitStore, FastifyRateLimitStoreCtor } from '@fastify/rate-limit';
import { sql } from 'kysely';
import type { Db } from '../db/index';

type Callback = (err: Error | null, res?: { current: number; ttl: number }) => void;

/** At runtime the plugin passes the merged route params, whose routeInfo is the route's options. */
interface RouteParams {
  routeInfo?: { method?: string | string[]; url?: string };
}

export function pgRateLimitStore(db: Db): FastifyRateLimitStoreCtor {
  return class PgRateLimitStore implements FastifyRateLimitStore {
    constructor(
      _globalParams?: unknown,
      private readonly prefix = '',
    ) {}

    incr(key: string, cb: Callback, timeWindow: number): void {
      const k = `${this.prefix}${key}`;
      sql<{ count: number; ttl: number }>`
        insert into rate_limits (key, count, reset_at)
        values (${k}, 1, now() + ${timeWindow} * interval '1 millisecond')
        on conflict (key) do update set
          count = case when rate_limits.reset_at <= now() then 1 else rate_limits.count + 1 end,
          reset_at = case when rate_limits.reset_at <= now() then excluded.reset_at else rate_limits.reset_at end
        returning count, greatest(0, extract(epoch from (reset_at - now())) * 1000)::int as ttl`
        .execute(db)
        .then(({ rows }) => cb(null, { current: rows[0]!.count, ttl: rows[0]!.ttl }))
        .catch((err: Error) => cb(err));
    }

    /** Non-mutating peek (used with `{ increment: false }`). */
    read(key: string, cb: Callback): void {
      const k = `${this.prefix}${key}`;
      sql<{ count: number; ttl: number }>`
        select count, greatest(0, extract(epoch from (reset_at - now())) * 1000)::int as ttl
        from rate_limits where key = ${k} and reset_at > now()`
        .execute(db)
        .then(({ rows }) => cb(null, { current: rows[0]?.count ?? 0, ttl: rows[0]?.ttl ?? 0 }))
        .catch((err: Error) => cb(err));
    }

    child(routeOptions: object): FastifyRateLimitStore {
      const params = routeOptions as RouteParams;
      const method = [params.routeInfo?.method ?? ''].flat().join(',');
      return new PgRateLimitStore(undefined, `${method} ${params.routeInfo?.url ?? ''}|`);
    }
  };
}
