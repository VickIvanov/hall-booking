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
import { API_PREFIX } from '@hb/shared';
import type { Config } from './config';
import type { Db } from './db/index';
import type { Clock } from './types/fastify';
import { authPlugin } from './lib/auth';
import { businessGuardPlugin } from './lib/business-guard';
import { registerErrorHandler } from './lib/error-handler';
import authRoutes from './modules/auth';
import businessRoutes from './modules/businesses';
import pricingRoutes from './modules/pricing';
import bookingRoutes from './modules/bookings';
import integrationRoutes from './modules/integrations';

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
    trustProxy: true,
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
  // Opt-in per route: { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }
  await app.register(rateLimit, { global: false });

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
    await app.db.selectNoFrom((eb) => eb.val(1).as('one')).execute();
    return { ok: true };
  });

  await app.register(authRoutes, { prefix: API_PREFIX });
  await app.register(businessRoutes, { prefix: API_PREFIX });
  await app.register(pricingRoutes, { prefix: API_PREFIX });
  await app.register(bookingRoutes, { prefix: API_PREFIX });
  await app.register(integrationRoutes, { prefix: API_PREFIX });

  await app.ready();
  return app;
}
