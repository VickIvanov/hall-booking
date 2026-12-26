import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { integrationAdminRoutes } from './integrations/admin';
import { externalRoutes } from './integrations/external';
import { inboundRoutes } from './integrations/inbound';

/**
 * Integrations (prefix /api/v1):
 *  GET|POST /businesses/:bid/integrations/endpoints, PATCH|DELETE .../endpoints/:id,
 *  GET .../endpoints/:id/secret, POST .../endpoints/:id/rotate-secret
 *  GET .../integrations/deliveries, GET .../deliveries/:id, POST .../deliveries/:id/retry
 *  GET .../integrations/inbound-events
 *  GET|POST .../integrations/api-keys, POST .../api-keys/:id/revoke
 *  POST /integrations/inbound/:endpointId   (HMAC-signed; raw-body parser lives in its own encapsulated plugin)
 *  GET|POST /external/bookings, GET|PATCH /external/bookings/:id   (X-Api-Key, Idempotency-Key)
 * Outbound webhooks are sent by the worker (src/worker.ts → integrations/delivery.ts).
 */
const integrationRoutes: FastifyPluginAsyncZod = async (app) => {
  await app.register(integrationAdminRoutes);
  await app.register(externalRoutes);
  // Encapsulated: the raw JSON parser must not leak to other routes.
  await app.register(inboundRoutes);
};

export default integrationRoutes;
