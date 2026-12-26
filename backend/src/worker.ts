/**
 * Webhook worker — separate process (`npm run start:worker -w @hb/backend`), safe to run N instances.
 * Owner: integrations. Contract:
 *  - dispatch: undispatched outbox_events → one webhook_deliveries row per active endpoint subscribed to the type
 *    (UNIQUE(endpoint_id, event_id) makes it idempotent), set dispatched_at. Claim with FOR UPDATE SKIP LOCKED.
 *  - deliver: due deliveries (status pending|failed, next_attempt_at <= now, not leased) claimed with FOR UPDATE
 *    SKIP LOCKED and leased with a claim token (the attempt is counted at claim); skip if an earlier (event_seq)
 *    delivery for the same endpoint+aggregate is not delivered/dead (ordering); SSRF check, POST signed JSON (see
 *    @hb/shared/webhook-signature), timeout WEBHOOK_TIMEOUT_MS; 2xx → delivered; else backoff
 *    base·2^(attempts-1) with jitter, → dead after WEBHOOK_MAX_ATTEMPTS. See integrations/delivery.ts.
 *  - housekeeping: expired idempotency keys, retention of finished deliveries / outbox / inbound / OTP / sessions.
 */
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import pino, { type Logger } from 'pino';
import { loadConfig, type Config } from './config';
import { createDb, type Db } from './db/index';
import {
  attemptDelivery,
  claimDueDeliveries,
  dispatchOutbox,
  LEASE_GRACE_MS,
  runHousekeeping,
  type DeliveryDeps,
} from './modules/integrations/delivery';
import type { ResolveHost } from './lib/url-guard';

export interface WorkerDeps {
  db: Db;
  config: Config;
  logger: Logger;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  now?: () => Date;
  /** Injectable jitter source (tests). */
  random?: () => number;
  /** Deliveries attempted concurrently (per tick in tick(); pool size in start()). */
  batchSize?: number;
  /** DNS for the send-time SSRF check (tests). */
  resolveHost?: ResolveHost;
  /** Purges / retention once a minute (default true; tests with a fake clock turn it off). */
  housekeeping?: boolean;
  /** Called after every completed continuous-mode pass (liveness heartbeat). */
  onPass?: () => void;
}

export interface TickResult {
  dispatched: number;
  delivered: number;
  failed: number;
  dead: number;
  /** Attempts whose lease was taken over meanwhile (outcome not recorded). */
  lost: number;
}

export interface Worker {
  /** One dispatch + delivery pass. Tests call this directly. */
  tick(): Promise<TickResult>;
  start(): void;
  stop(): Promise<void>;
}

export function createWorker(deps: WorkerDeps): Worker {
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<unknown> | null = null;
  let stopped = false;
  /** Attempts in flight in the continuous (start()) mode. */
  const inflight = new Set<Promise<void>>();

  const now = deps.now ?? (() => new Date());
  const batchSize = deps.batchSize ?? 20;
  const deliveryDeps: DeliveryDeps = {
    db: deps.db,
    config: deps.config,
    logger: deps.logger,
    fetch: deps.fetch,
    now,
    random: deps.random,
    resolveHost: deps.resolveHost,
  };
  let lastPurge = 0;

  async function dispatch(result: TickResult): Promise<void> {
    // Drain the outbox (bounded) so fresh events are delivered in the same pass.
    for (let i = 0; i < 10; i += 1) {
      const n = await dispatchOutbox(deps.db, now());
      result.dispatched += n;
      if (n === 0) break;
    }
  }

  function claim(limit: number) {
    return claimDueDeliveries(
      deps.db,
      now(),
      limit,
      deps.config.WEBHOOK_TIMEOUT_MS + LEASE_GRACE_MS,
      deps.config.WEBHOOK_MAX_ATTEMPTS,
    );
  }

  async function housekeeping(): Promise<void> {
    if (deps.housekeeping !== false && Date.now() - lastPurge > 60_000) {
      lastPurge = Date.now();
      // One replica at a time (advisory lock); batched statements (see delivery.ts).
      await runHousekeeping(deps.db, now(), deps.config.RETENTION_DAYS);
    }
  }

  /** One dispatch + claim + attempts pass that waits for all its attempts (tests, one-shot runs). */
  async function tick(): Promise<TickResult> {
    const result: TickResult = { dispatched: 0, delivered: 0, failed: 0, dead: 0, lost: 0 };
    await dispatch(result);
    const claimed = await claim(batchSize);
    const outcomes = await Promise.all(claimed.map((d) => attemptDelivery(deliveryDeps, d)));
    for (const o of outcomes) result[o] += 1;
    await housekeeping();
    return result;
  }

  /**
   * Continuous mode: attempts run as a pool of `batchSize` slots — a pass claims only as many deliveries as there are
   * free slots and does not wait for them, so one slow endpoint never holds a whole batch (no per-tick barrier); a
   * slot freed by a finished attempt is refilled on the next pass.
   */
  async function pump(): Promise<void> {
    const result: TickResult = { dispatched: 0, delivered: 0, failed: 0, dead: 0, lost: 0 };
    await dispatch(result);
    const free = batchSize - inflight.size;
    if (free > 0) {
      for (const d of await claim(free)) {
        const p: Promise<void> = attemptDelivery(deliveryDeps, d)
          .then(() => undefined)
          .catch((err: unknown) => deps.logger.error({ err, deliveryId: d.id }, 'webhook attempt failed'))
          .finally(() => inflight.delete(p));
        inflight.add(p);
      }
    }
    await housekeeping();
    deps.onPass?.();
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      running = pump()
        .catch((err: unknown) => deps.logger.error({ err }, 'worker pass failed'))
        .finally(() => {
          running = null;
          schedule();
        });
    }, deps.config.WORKER_POLL_INTERVAL_MS);
  }

  return {
    tick,
    start() {
      stopped = false;
      schedule();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
      await Promise.all([...inflight]);
    },
  };
}

/**
 * Single-container deployments (RUN_WORKER_IN_PROCESS=1, e.g. the Render free plan): the API process runs the worker
 * on its own DB pool and stops it on close. Returns the started worker, or null when the flag is off (the worker runs as
 * a separate process — docker compose). Safe next to separate workers: claims use FOR UPDATE SKIP LOCKED.
 */
export function startInProcessWorker(deps: Omit<WorkerDeps, 'config'> & { config: Config }): Worker | null {
  if (!deps.config.RUN_WORKER_IN_PROCESS) return null;
  const worker = createWorker(deps);
  worker.start();
  deps.logger.info('webhook worker started in-process');
  return worker;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL, name: 'worker' });
  const db = createDb(config.DATABASE_URL, {
    max: 5,
    ssl: config.DATABASE_SSL,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    idleInTransactionTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
    onIdleError: (err) => logger.warn({ err }, 'idle Postgres connection lost; the pool replaces it'),
  });
  // Liveness for the compose healthcheck: the file's mtime is refreshed after every completed pass, so a worker that
  // is stuck or cannot reach the DB goes stale (see docker-compose.yml).
  const heartbeatFile = process.env.WORKER_HEARTBEAT_FILE;
  const worker = createWorker({
    db,
    config,
    logger,
    onPass: heartbeatFile
      ? () => {
          try {
            writeFileSync(heartbeatFile, String(Date.now()));
          } catch (err) {
            logger.warn({ err }, 'cannot write worker heartbeat');
          }
        }
      : undefined,
  });
  worker.start();
  logger.info('worker started');
  const shutdown = async () => {
    await worker.stop();
    await db.destroy();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
