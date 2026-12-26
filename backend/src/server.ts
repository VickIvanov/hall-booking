import { buildApp } from './app';
import { loadConfig } from './config';
import pino from 'pino';
import { createDb } from './db/index';

const config = loadConfig();
const dbLog = pino({ level: config.LOG_LEVEL, name: 'db' });
const db = createDb(config.DATABASE_URL, {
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

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await db.destroy();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.PORT, host: config.HOST });
