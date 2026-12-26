import { buildApp } from './app';
import { loadConfig } from './config';
import { createDb } from './db/index';

const config = loadConfig();
const db = createDb(config.DATABASE_URL);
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
