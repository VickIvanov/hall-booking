/**
 * Webhook delivery engine (used by worker.ts). Delivery semantics: at-least-once, consumers dedupe on X-Webhook-Id.
 *
 *  dispatch  — undispatched outbox events → one webhook_deliveries row per subscribed endpoint, active or paused
 *              (a paused endpoint's deliveries wait and are sent once it is re-enabled — nothing is dropped).
 *              Events are claimed with FOR UPDATE SKIP LOCKED; UNIQUE(endpoint_id, event_id) makes it idempotent.
 *  claim     — due deliveries of active endpoints are locked with FOR UPDATE SKIP LOCKED and leased in a short
 *              transaction: claim_id (token) + locked_until, and the attempt is counted right there. No DB lock is
 *              held during HTTP. Only the holder of the current claim_id may record the outcome, so a worker that
 *              stalled past its lease (or a delivery retried manually meanwhile) can never overwrite a newer result.
 *              A lease that expires without an outcome (worker crashed / killed mid-send) has used up its attempt:
 *              a poison delivery reaches WEBHOOK_MAX_ATTEMPTS and goes dead instead of being re-sent forever.
 *  ordering  — a delivery is not claimable while an earlier event (event_seq) of the same booking for the same
 *              endpoint is still pending/failed (or not yet dispatched at all). Dead ones do not block.
 *  attempt   — SSRF check of the destination (resolved addresses), signed POST, 2xx = delivered; otherwise
 *              exponential backoff with jitter, dead after WEBHOOK_MAX_ATTEMPTS. Response bodies are never stored
 *              (only the status code / an error class) — the log is tenant-visible.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Logger } from 'pino';
import { signRequest } from '@hb/shared/webhook-signature';
import type { WebhookEventType } from '@hb/shared';
import { webhookUrlPolicy, type Config } from '../../config';
import type { Db } from '../../db/index';
import type { EventSourceDb } from '../../db/types';
import { withTx } from '../../lib/tx';
import {
  isAllowlisted,
  resolveHostDns,
  webhookDestinationProblem,
  webhookUrlProblem,
  type ResolveHost,
} from '../../lib/url-guard';
import {
  BlockedDestinationError,
  postWebhook,
  TransportTimeoutError,
  withDeadline,
} from '../../lib/webhook-transport';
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
  /**
   * Test seam: when given, requests go through it after a resolve-time SSRF check. Production leaves it unset and
   * uses the connection-pinned transport (lib/webhook-transport.ts), which is DNS-rebinding safe.
   */
  fetch?: typeof fetch;
  now: () => Date;
  random?: () => number;
  /** DNS resolution for the send-time SSRF check (injectable for tests). */
  resolveHost?: ResolveHost;
}

/**
 * next_attempt_at of deliveries whose endpoint is paused: far in the future, so the due-index scan of every claim
 * never walks a paused backlog (the claim's is_active join stays as a safety net). Toggling is_active parks /
 * un-parks them (trigger in migration 003, which uses the same literal).
 */
export const PAUSED_UNTIL = new Date('9999-01-01T00:00:00.000Z');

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
    // Paused endpoints get their deliveries too, parked at PAUSED_UNTIL (out of the due scan); re-enabling the
    // endpoint makes them due again (trigger).
    const endpoints = await trx
      .selectFrom('integration_endpoints')
      .select(['id', 'business_id', 'event_types', 'is_active'])
      .where('business_id', 'in', businessIds)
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
          next_attempt_at: ep.is_active ? now : PAUSED_UNTIL,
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
  /** Lease token: the outcome is recorded only while this is still the delivery's claim. */
  claimId: string;
  /** Attempts including this one (counted at claim time). */
  attempts: number;
  replay: boolean;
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

/** Default cap of concurrent attempts per endpoint (see claimDueDeliveries). */
export const DEFAULT_PER_ENDPOINT_IN_FLIGHT = 4;

/** Error recorded when a lease expired without an outcome (the worker died or hung mid-attempt). */
export const LOST_LEASE_ERROR = 'Попытка прервана: обработчик не сообщил результат (истёк срок аренды)';

/**
 * Locks + leases up to `limit` due deliveries, respecting per-booking ordering. Each claim counts as an attempt.
 * A delivery whose previous lease expired without an outcome is marked dead instead when it has no attempts left.
 */
export async function claimDueDeliveries(
  db: Db,
  now: Date,
  limit: number,
  leaseMs: number,
  maxAttempts = Number.POSITIVE_INFINITY,
  /** Attempts in flight per endpoint at most (fairness between tenants). */
  perEndpoint = DEFAULT_PER_ENDPOINT_IN_FLIGHT,
): Promise<ClaimedDelivery[]> {
  return withTx(db, async (trx) => {
    // Candidates (no locks): due deliveries of active endpoints whose predecessors for the booking are done, at most
    // `perEndpoint` per endpoint INCLUDING attempts already in flight — one slow or failing tenant endpoint can never
    // fill a batch, so every other tenant's deliveries are claimed in the same pass.
    const candidates = await trx
      .with('due', (qb) =>
        qb
          .selectFrom('webhook_deliveries as d')
          .innerJoin('integration_endpoints as e', 'e.id', 'd.endpoint_id')
          .select([
            'd.id',
            'd.endpoint_id',
            'd.next_attempt_at',
            'd.event_seq',
            sql<number>`row_number() over (partition by d.endpoint_id order by d.next_attempt_at, d.event_seq)`.as(
              'rn',
            ),
          ])
          .where('e.is_active', '=', true)
          .where('d.status', 'in', ['pending', 'failed'])
          .where('d.next_attempt_at', '<=', now)
          .where((eb) => eb.or([eb('d.locked_until', 'is', null), eb('d.locked_until', '<=', now)]))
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
          ),
      )
      .with('busy', (qb) =>
        qb
          .selectFrom('webhook_deliveries')
          .select(['endpoint_id', sql<number>`count(*)::int`.as('n')])
          .where('status', 'in', ['pending', 'failed'])
          .where('locked_until', '>', now)
          .groupBy('endpoint_id'),
      )
      .selectFrom('due')
      .leftJoin('busy', 'busy.endpoint_id', 'due.endpoint_id')
      .select('due.id')
      .where(sql<boolean>`due.rn + coalesce(busy.n, 0) <= ${perEndpoint}`)
      .orderBy('due.next_attempt_at')
      .orderBy('due.event_seq')
      .limit(limit)
      .execute();
    if (candidates.length === 0) return [];

    // Lock what is still claimable (a concurrent worker may have taken some meanwhile).
    const due = await trx
      .selectFrom('webhook_deliveries as d')
      .select(['d.id', 'd.attempts', 'd.claim_id'])
      .where(
        'd.id',
        'in',
        candidates.map((c) => c.id),
      )
      .where('d.status', 'in', ['pending', 'failed'])
      .where('d.next_attempt_at', '<=', now)
      .where((eb) => eb.or([eb('d.locked_until', 'is', null), eb('d.locked_until', '<=', now)]))
      .orderBy('d.next_attempt_at')
      .orderBy('d.event_seq')
      .forUpdate()
      .skipLocked()
      .execute();
    if (due.length === 0) return [];

    // Lease expired without an outcome and no attempts left → dead (the lost attempt was counted at its claim).
    const exhausted = due.filter((r) => r.claim_id !== null && r.attempts >= maxAttempts).map((r) => r.id);
    if (exhausted.length > 0) {
      await trx
        .updateTable('webhook_deliveries')
        .set({
          status: 'dead',
          claim_id: null,
          locked_until: null,
          last_error: LOST_LEASE_ERROR,
          next_attempt_at: now,
        })
        .where('id', 'in', exhausted)
        .execute();
    }
    const ids = due.filter((r) => !exhausted.includes(r.id)).map((r) => r.id);
    if (ids.length === 0) return [];

    const claimId = randomUUID();
    const leaseEnd = new Date(now.getTime() + leaseMs);
    await trx
      .updateTable('webhook_deliveries')
      .set((eb) => ({
        claim_id: claimId,
        locked_until: leaseEnd,
        next_attempt_at: leaseEnd,
        attempts: eb('attempts', '+', 1),
        last_attempt_at: now,
        // The previous claim never reported back: keep that visible until this attempt records its outcome.
        last_error: sql<
          string | null
        >`case when ${eb.ref('claim_id')} is not null then ${LOST_LEASE_ERROR} else ${eb.ref('last_error')} end`,
      }))
      .where('id', 'in', ids)
      .execute();

    const rows = await trx
      .selectFrom('webhook_deliveries as d')
      .innerJoin('integration_endpoints as e', 'e.id', 'd.endpoint_id')
      .innerJoin('outbox_events as o', 'o.id', 'd.event_id')
      .select([
        'd.id',
        'd.attempts',
        'd.replay',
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
      claimId,
      attempts: r.attempts,
      replay: r.replay,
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

const NETWORK_ERROR = 'Ошибка сети: соединение не установлено или прервано';

/** 'lost' = the lease was lost meanwhile (another claim / manual retry); the outcome was not recorded. */
export type AttemptOutcome = 'delivered' | 'failed' | 'dead' | 'lost';

/** Drains (and discards) at most `maxBytes` of the body so the connection can be reused; never stored. */
async function drain(res: Response, maxBytes: number): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
    }
  } catch {
    // body errors are irrelevant for the outcome
  } finally {
    await reader.cancel().catch(() => undefined);
  }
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
  // Short, human (Russian) error class only: response bodies and resolver details never reach the tenant-visible log.
  let error: string | null = null;
  const timeoutError = `Нет ответа за ${config.WEBHOOK_TIMEOUT_MS} мс`;
  const requestHeaders = {
    ...headers,
    'User-Agent': 'hall-booking-webhooks/1.0',
    ...(d.replay && { 'X-Webhook-Replay': '1' }),
  };
  const policy = webhookUrlPolicy(config);
  if (deps.fetch) {
    // Test seam: resolve-time check, then the injected fetch.
    error = await withDeadline(
      webhookDestinationProblem(d.url, policy, deps.resolveHost ?? resolveHostDns),
      config.WEBHOOK_TIMEOUT_MS,
    ).catch(() => timeoutError);
    if (error === null) {
      try {
        const res = await deps.fetch(d.url, {
          method: 'POST',
          headers: requestHeaders,
          body: rawBody,
          redirect: 'manual',
          signal: AbortSignal.timeout(config.WEBHOOK_TIMEOUT_MS),
        });
        statusCode = res.status;
        await drain(res, 2048);
      } catch (err) {
        const e = err as Error;
        error = e.name === 'TimeoutError' || e.name === 'AbortError' ? timeoutError : NETWORK_ERROR;
      }
    }
  } else {
    // Production: syntactic check here; the DNS check is pinned to the connection itself (no second resolution).
    error = webhookUrlProblem(d.url, policy);
    if (error === null) {
      try {
        statusCode = await postWebhook(d.url, {
          headers: requestHeaders,
          body: rawBody,
          timeoutMs: config.WEBHOOK_TIMEOUT_MS,
          resolve: deps.resolveHost,
          allowInternal: isAllowlisted(new URL(d.url), policy.allowedPrefixes),
        });
      } catch (err) {
        error =
          err instanceof BlockedDestinationError
            ? err.reason
            : err instanceof TransportTimeoutError
              ? timeoutError
              : NETWORK_ERROR;
      }
    }
  }
  if (error === null && statusCode !== null && (statusCode < 200 || statusCode >= 300)) {
    error = `HTTP ${statusCode}`;
  }

  const finishedAt = deps.now();
  if (error === null) {
    const res = await deps.db
      .updateTable('webhook_deliveries')
      .set({
        status: 'delivered',
        claim_id: null,
        locked_until: null,
        last_attempt_at: finishedAt,
        last_status_code: statusCode,
        last_error: null,
        delivered_at: finishedAt,
      })
      .where('id', '=', d.id)
      .where('claim_id', '=', d.claimId)
      .where('status', 'in', ['pending', 'failed'])
      .executeTakeFirst();
    return Number(res.numUpdatedRows) === 1 ? 'delivered' : lost(deps, d);
  }

  const dead = d.attempts >= config.WEBHOOK_MAX_ATTEMPTS;
  const delay = computeBackoffMs(d.attempts, config.WEBHOOK_BACKOFF_BASE_MS, deps.random);
  const res = await deps.db
    .updateTable('webhook_deliveries')
    .set({
      status: dead ? 'dead' : 'failed',
      claim_id: null,
      locked_until: null,
      last_attempt_at: finishedAt,
      last_status_code: statusCode,
      last_error: error,
      next_attempt_at: dead ? finishedAt : new Date(finishedAt.getTime() + delay),
    })
    .where('id', '=', d.id)
    .where('claim_id', '=', d.claimId)
    .where('status', 'in', ['pending', 'failed'])
    .executeTakeFirst();
  if (Number(res.numUpdatedRows) !== 1) return lost(deps, d);
  deps.logger.warn(
    { deliveryId: d.id, eventId: d.event.id, attempts: d.attempts, dead, error },
    'webhook delivery failed',
  );
  return dead ? 'dead' : 'failed';
}

function lost(deps: DeliveryDeps, d: ClaimedDelivery): 'lost' {
  deps.logger.warn(
    { deliveryId: d.id, eventId: d.event.id },
    'webhook delivery lease lost: outcome not recorded (re-claimed or retried meanwhile)',
  );
  return 'lost';
}

/** Deletes expired Idempotency-Key records (24h TTL). */
export async function purgeExpiredIdempotencyKeys(db: Db, now: Date): Promise<number> {
  const res = await db.deleteFrom('idempotency_keys').where('expires_at', '<', now).executeTakeFirst();
  return Number(res.numDeletedRows);
}

export interface RetentionResult {
  /** Deliveries of long-paused endpoints marked dead. */
  pausedExpired: number;
  deliveries: number;
  outboxEvents: number;
  inboundEvents: number;
  otpChallenges: number;
  otpFailures: number;
  sessions: number;
  rateLimits: number;
}

/**
 * Retention for the append-only tables: finished (delivered / dead) deliveries, dispatched outbox events that have
 * nothing left to deliver, inbound events older than `days`; expired OTP challenges / failures, dead sessions and
 * expired rate-limit buckets after a day.
 */
export async function purgeOldRecords(db: Db, now: Date, days: number): Promise<RetentionResult> {
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const dayAgo = new Date(now.getTime() - 86_400_000);
  const n = (r: { numDeletedRows: bigint }) => Number(r.numDeletedRows);
  // A backlog parked for an endpoint paused longer than the retention period is given up (visible as dead).
  const pausedExpired = n(
    await db
      .updateTable('webhook_deliveries')
      .set({
        status: 'dead',
        next_attempt_at: now,
        last_error: `Интеграция приостановлена дольше ${days} дн. — доставка прекращена`,
      })
      .where('status', 'in', ['pending', 'failed'])
      .where('next_attempt_at', '>=', PAUSED_UNTIL)
      .where('created_at', '<', cutoff)
      .executeTakeFirst()
      .then((r) => ({ numDeletedRows: r.numUpdatedRows })),
  );
  const deliveries = n(
    await db
      .deleteFrom('webhook_deliveries')
      .where('status', 'in', ['delivered', 'dead'])
      .where('updated_at', '<', cutoff)
      .executeTakeFirst(),
  );
  const outboxEvents = n(
    await db
      .deleteFrom('outbox_events as o')
      .where('o.dispatched_at', '<', cutoff)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('webhook_deliveries as d')
              .select(sql<number>`1`.as('one'))
              .whereRef('d.event_id', '=', 'o.id')
              .where('d.status', 'in', ['pending', 'failed']),
          ),
        ),
      )
      .executeTakeFirst(),
  );
  const inboundEvents = n(
    await db.deleteFrom('inbound_events').where('received_at', '<', cutoff).executeTakeFirst(),
  );
  const otpChallenges = n(
    await db.deleteFrom('otp_challenges').where('expires_at', '<', dayAgo).executeTakeFirst(),
  );
  const otpFailures = n(
    await db.deleteFrom('otp_failures').where('created_at', '<', dayAgo).executeTakeFirst(),
  );
  const sessions = n(
    await db
      .deleteFrom('sessions')
      .where((eb) => eb.or([eb('expires_at', '<', dayAgo), eb('revoked_at', '<', dayAgo)]))
      .executeTakeFirst(),
  );
  const rateLimits = n(await db.deleteFrom('rate_limits').where('reset_at', '<', now).executeTakeFirst());
  return {
    pausedExpired,
    deliveries,
    outboxEvents,
    inboundEvents,
    otpChallenges,
    otpFailures,
    sessions,
    rateLimits,
  };
}
