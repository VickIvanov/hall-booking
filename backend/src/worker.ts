/**
 * Webhook worker — separate process (`npm run start:worker -w @hb/backend`), safe to run N instances.
 * Owner: integrations. Contract:
 *  - dispatch: undispatched outbox_events → one webhook_deliveries row per active endpoint subscribed to the type
 *    (UNIQUE(endpoint_id, event_id) makes it idempotent), set dispatched_at. Claim with FOR UPDATE SKIP LOCKED.
 *  - deliver: due deliveries (status pending|failed, next_attempt_at <= now) claimed with FOR UPDATE SKIP LOCKED;
 *    skip if an earlier (event_seq) delivery for the same endpoint+aggregate is not delivered/dead (ordering);
 *    POST signed JSON (see @hb/shared/webhook-signature), timeout WEBHOOK_TIMEOUT_MS; 2xx → delivered;
 *    else attempts++, backoff base·2^(attempts-1) with jitter, → dead after WEBHOOK_MAX_ATTEMPTS.
 */
import { pathToFileURL } from 'node:url';
import pino, { type Logger } from 'pino';
import { loadConfig, type Config } from './config';
import { createDb, type Db } from './db/index';

export interface WorkerDeps {
  db: Db;
  config: Config;
  logger: Logger;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  now?: () => Date;
}

export interface TickResult {
  dispatched: number;
  delivered: number;
  failed: number;
  dead: number;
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

  async function tick(): Promise<TickResult> {
    // TODO(integrations): implement dispatch + delivery.
    return { dispatched: 0, delivered: 0, failed: 0, dead: 0 };
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      running = tick()
        .catch((err: unknown) => deps.logger.error({ err }, 'worker tick failed'))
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
    },
  };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL, name: 'worker' });
  const db = createDb(config.DATABASE_URL, { max: 5 });
  const worker = createWorker({ db, config, logger });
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
