/**
 * Webhook delivery engine (used by worker.ts). Delivery semantics: at-least-once, consumers dedupe on X-Webhook-Id.
 *
 *  dispatch  — undispatched outbox events → one webhook_deliveries row per active subscribed endpoint.
 *              Events are claimed with FOR UPDATE SKIP LOCKED; UNIQUE(endpoint_id, event_id) makes it idempotent.
 *  claim     — due deliveries are locked with FOR UPDATE SKIP LOCKED and leased (next_attempt_at pushed past the
 *              HTTP timeout) in a short transaction, so N workers never send the same delivery concurrently and no
 *              DB lock is held during HTTP. A crashed worker's lease simply expires and the delivery is retried.
 *  ordering  — a delivery is not claimable while an earlier event (event_seq) of the same booking for the same
 *              endpoint is still pending/failed (or not yet dispatched at all). Dead ones do not block.
 *  attempt   — signed POST, 2xx = delivered; otherwise attempts++ and exponential backoff with jitter, dead after
 *              WEBHOOK_MAX_ATTEMPTS.
 */
import { sql } from 'kysely';
import type { Logger } from 'pino';
import { signRequest } from '@hb/shared/webhook-signature';
import type { WebhookEventType } from '@hb/shared';
import type { Config } from '../../config';
import type { Db } from '../../db/index';
import type { EventSourceDb } from '../../db/types';
import { withTx } from '../../lib/tx';
import { buildWebhookPayload } from './payload';

/** Longest backoff between automatic attempts. */
export const MAX_BACKOFF_MS = 6 * 3600 * 1000;
/** Extra lease time on top of the HTTP timeout while a delivery is in flight. */
export const LEASE_GRACE_MS = 60_000;

/**
 * Delay before the next attempt after `attempt` failed attempts (1-based):
 * base·2^(attempt-1), capped, with ±20% jitter so that retries of many deliveries do not synchronize.
 */
export function computeBackoffMs(
  attempt: number,
  baseMs: number,
  random: () => number = Math.random,
): number {
  const exp = Math.min(baseMs * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
  return Math.round(exp * (0.8 + 0.4 * random()));
}

export interface DeliveryDeps {
  db: Db;
  config: Config;
  logger: Logger;
  fetch: typeof fetch;
  now: () => Date;
  random?: () => number;
}

/** Fans out a batch of undispatched outbox events. Returns the number of events dispatched. */
export async function dispatchOutbox(db: Db, now: Date, limit = 100): Promise<number> {
  return withTx(db, async (trx) => {
    const events = await trx
      .selectFrom('outbox_events')
      .select(['id', 'seq', 'business_id', 'aggregate_id', 'type'])
      .where('dispatched_at', 'is', null)
      .orderBy('seq')
      .limit(limit)
      .forUpdate()
      .skipLocked()
      .execute();
    if (events.length === 0) return 0;

    const businessIds = [...new Set(events.map((e) => e.business_id))];
    const endpoints = await trx
      .selectFrom('integration_endpoints')
      .select(['id', 'business_id', 'event_types'])
      .where('business_id', 'in', businessIds)
      .where('is_active', '=', true)
      .execute();

    const rows = events.flatMap((ev) =>
      endpoints
        .filter((ep) => ep.business_id === ev.business_id && ep.event_types.includes(ev.type))
        .map((ep) => ({
          business_id: ev.business_id,
          endpoint_id: ep.id,
          event_id: ev.id,
          event_seq: ev.seq,
          aggregate_id: ev.aggregate_id,
          event_type: ev.type,
          next_attempt_at: now,
        })),
    );
    if (rows.length > 0) {
      await trx
        .insertInto('webhook_deliveries')
        .values(rows)
        .onConflict((oc) => oc.columns(['endpoint_id', 'event_id']).doNothing())
        .execute();
    }
    await trx
      .updateTable('outbox_events')
      .set({ dispatched_at: now })
      .where(
        'id',
        'in',
        events.map((e) => e.id),
      )
      .execute();
    return events.length;
  });
}

export interface ClaimedDelivery {
  id: string;
  attempts: number;
  url: string;
  secret: string;
  event: {
    id: string;
    business_id: string;
    type: WebhookEventType;
    source: EventSourceDb;
    payload: unknown;
    created_at: Date;
  };
}

/** Locks + leases up to `limit` due deliveries, respecting per-booking ordering. */
export async function claimDueDeliveries(
  db: Db,
  now: Date,
  limit: number,
  leaseMs: number,
): Promise<ClaimedDelivery[]> {
  return withTx(db, async (trx) => {
    const due = await trx
      .selectFrom('webhook_deliveries as d')
      .innerJoin('integration_endpoints as e', 'e.id', 'd.endpoint_id')
      .select('d.id')
      .where('e.is_active', '=', true)
      .where('d.status', 'in', ['pending', 'failed'])
      .where('d.next_attempt_at', '<=', now)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('webhook_deliveries as p')
              .select(sql<number>`1`.as('one'))
              .whereRef('p.endpoint_id', '=', 'd.endpoint_id')
              .whereRef('p.aggregate_id', '=', 'd.aggregate_id')
              .whereRef('p.event_seq', '<', 'd.event_seq')
              .where('p.status', 'in', ['pending', 'failed']),
          ),
        ),
      )
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('outbox_events as o')
              .select(sql<number>`1`.as('one'))
              .whereRef('o.aggregate_id', '=', 'd.aggregate_id')
              .whereRef('o.seq', '<', 'd.event_seq')
              .where('o.dispatched_at', 'is', null),
          ),
        ),
      )
      .orderBy('d.next_attempt_at')
      .orderBy('d.event_seq')
      .limit(limit)
      .forUpdate('d')
      .skipLocked()
      .execute();
    if (due.length === 0) return [];
    const ids = due.map((r) => r.id);

    await trx
      .updateTable('webhook_deliveries')
      .set({ next_attempt_at: new Date(now.getTime() + leaseMs) })
      .where('id', 'in', ids)
      .execute();

    const rows = await trx
      .selectFrom('webhook_deliveries as d')
      .innerJoin('integration_endpoints as e', 'e.id', 'd.endpoint_id')
      .innerJoin('outbox_events as o', 'o.id', 'd.event_id')
      .select([
        'd.id',
        'd.attempts',
        'd.event_seq',
        'e.url',
        'e.secret',
        'o.id as event_id',
        'o.business_id',
        'o.type',
        'o.source',
        'o.payload',
        'o.created_at',
      ])
      .where('d.id', 'in', ids)
      .orderBy('d.event_seq')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      attempts: r.attempts,
      url: r.url,
      secret: r.secret,
      event: {
        id: r.event_id,
        business_id: r.business_id,
        type: r.type,
        source: r.source,
        payload: r.payload,
        created_at: r.created_at,
      },
    }));
  });
}

export type AttemptOutcome = 'delivered' | 'failed' | 'dead';

/** Reads at most `maxBytes` of the body (a misbehaving endpoint must not make us buffer megabytes). */
async function readPrefix(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // body errors are irrelevant for the outcome
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** One HTTP attempt + result bookkeeping. Never throws for transport errors. */
export async function attemptDelivery(deps: DeliveryDeps, d: ClaimedDelivery): Promise<AttemptOutcome> {
  const { config } = deps;
  const rawBody = JSON.stringify(buildWebhookPayload(d.event));
  const startedAt = deps.now();
  const headers = signRequest({
    secret: d.secret,
    id: d.event.id,
    event: d.event.type,
    rawBody,
    nowSec: Math.floor(startedAt.getTime() / 1000),
  });

  let statusCode: number | null = null;
  let error: string | null = null;
  try {
    const res = await deps.fetch(d.url, {
      method: 'POST',
      headers: { ...headers, 'User-Agent': 'hall-booking-webhooks/1.0' },
      body: rawBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(config.WEBHOOK_TIMEOUT_MS),
    });
    statusCode = res.status;
    const text = await readPrefix(res, 2048);
    if (res.status < 200 || res.status >= 300) error = truncate(`HTTP ${res.status}: ${text}`, 500);
  } catch (err) {
    const e = err as Error;
    error =
      e.name === 'TimeoutError' || e.name === 'AbortError'
        ? `timeout after ${config.WEBHOOK_TIMEOUT_MS} ms`
        : truncate(`network error: ${e.message}`, 500);
  }

  const finishedAt = deps.now();
  const attempts = d.attempts + 1;
  if (error === null) {
    await deps.db
      .updateTable('webhook_deliveries')
      .set({
        status: 'delivered',
        attempts,
        last_attempt_at: finishedAt,
        last_status_code: statusCode,
        last_error: null,
        delivered_at: finishedAt,
      })
      .where('id', '=', d.id)
      .execute();
    return 'delivered';
  }

  const dead = attempts >= config.WEBHOOK_MAX_ATTEMPTS;
  const delay = computeBackoffMs(attempts, config.WEBHOOK_BACKOFF_BASE_MS, deps.random);
  await deps.db
    .updateTable('webhook_deliveries')
    .set({
      status: dead ? 'dead' : 'failed',
      attempts,
      last_attempt_at: finishedAt,
      last_status_code: statusCode,
      last_error: error,
      next_attempt_at: dead ? finishedAt : new Date(finishedAt.getTime() + delay),
    })
    .where('id', '=', d.id)
    .execute();
  deps.logger.warn(
    { deliveryId: d.id, eventId: d.event.id, attempts, dead, error },
    'webhook delivery failed',
  );
  return dead ? 'dead' : 'failed';
}

/** Deletes expired Idempotency-Key records (24h TTL). */
export async function purgeExpiredIdempotencyKeys(db: Db, now: Date): Promise<number> {
  const res = await db.deleteFrom('idempotency_keys').where('expires_at', '<', now).executeTakeFirst();
  return Number(res.numDeletedRows);
}
