import { buildApp } from './app';
import { loadConfig } from './config';
import pino from 'pino';
import { createDb } from './db/index';
import { startInProcessWorker } from './worker';

const config = loadConfig();
const dbLog = pino({ level: config.LOG_LEVEL, name: 'db' });
const db = createDb(config.DATABASE_URL, {
  ssl: config.DATABASE_SSL,
  statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  idleInTransactionTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
  onIdleError: (err) => dbLog.warn({ err }, 'idle Postgres connection lost; the pool replaces it'),
});
const app = await buildApp({
  config,
  db,
  logger: {
    level: config.LOG_LEVEL,
    ...(config.NODE_ENV === 'development' && { transport: { target: 'pino-pretty' } }),
  },
});

// RUN_WORKER_IN_PROCESS=1: webhook worker inside this process (single-container deploys); compose runs it separately.
// It shares the API's pool: its statements are short (claims / status updates; HTTP calls run outside transactions).
const worker = startInProcessWorker({
  db,
  config,
  logger: pino({ level: config.LOG_LEVEL, name: 'worker' }),
});

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await worker?.stop();
  await app.close();
  await db.destroy();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.PORT, host: config.HOST });
