import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { API_PREFIX } from '@hb/shared';
import { trustProxySetting, type Config } from './config';
import type { Db } from './db/index';
import type { Clock } from './types/fastify';
import { authPlugin } from './lib/auth';
import { businessGuardPlugin } from './lib/business-guard';
import { registerErrorHandler } from './lib/error-handler';
import { createLimiters } from './lib/limiters';
import { pgRateLimitStore } from './lib/rate-limit-store';
import authRoutes from './modules/auth/routes';
import businessRoutes from './modules/businesses/routes';
import pricingRoutes from './modules/pricing/routes';
import bookingRoutes from './modules/bookings/routes';
import integrationRoutes from './modules/integrations/routes';

export interface BuildAppOptions {
  config: Config;
  db: Db;
  clock?: Clock;
  logger?: FastifyServerOptions['logger'];
}

/** App factory — used by server.ts and by tests (app.inject). Does not listen. */
export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? false,
    // Only the configured proxy hops are trusted for X-Forwarded-For (TRUST_PROXY, e.g. 1 behind nginx);
    // trusting everything would let any client pick its own req.ip and bypass every per-IP limit.
    trustProxy: trustProxySetting(opts.config),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.decorate('db', opts.db);
  app.decorate('config', opts.config);
  app.decorate('clock', opts.clock ?? { now: () => new Date() });

  registerErrorHandler(app);

  await app.register(cors, {
    origin: opts.config.CORS_ORIGIN.split(',').map((s) => s.trim()),
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'If-Match', 'Idempotency-Key', 'X-Api-Key'],
  });
  // Opt-in per route: { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }. Counters live in Postgres
  // (shared by all replicas) unless RATE_LIMIT_STORE=memory.
  await app.register(rateLimit, {
    global: false,
    ...(opts.config.RATE_LIMIT_STORE === 'postgres' && { store: pgRateLimitStore(opts.db) }),
  });
  app.decorate('limiters', createLimiters(app));

  await app.register(swagger, {
    openapi: {
      info: { title: 'Hall Booking API', version: '1.0.0' },
      components: {
        securitySchemes: {
          bearer: { type: 'http', scheme: 'bearer' },
          apiKey: { type: 'apiKey', in: 'header', name: 'X-Api-Key' },
        },
      },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/api/docs' });

  await app.register(authPlugin);
  await app.register(businessGuardPlugin);

  app.get('/api/health', async () => {
    // change_feed_lag_sec: age of the oldest transaction in the cluster that holds back the snapshot xmin. The
    // external change feed (GET /external/bookings?cursor=…) only returns writes older than it, so this is how far
    // the feed may lag behind (0 = no long transaction). Visible fully to a superuser / pg_read_all_stats role.
    const { rows } = await sql<{ lag: number }>`
      select coalesce(extract(epoch from now() - min(xact_start)), 0)::float8 as lag
      from pg_stat_activity
      where pid <> pg_backend_pid() and (backend_xid is not null or backend_xmin is not null)`.execute(
      app.db,
    );
    return { ok: true, change_feed_lag_sec: Math.round(rows[0]?.lag ?? 0) };
  });

  await app.register(authRoutes, { prefix: API_PREFIX });
  await app.register(businessRoutes, { prefix: API_PREFIX });
  await app.register(pricingRoutes, { prefix: API_PREFIX });
  await app.register(bookingRoutes, { prefix: API_PREFIX });
  await app.register(integrationRoutes, { prefix: API_PREFIX });

  await app.ready();
  return app;
}
