import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

/**
 * Integrations (prefix /api/v1):
 *  GET|POST /businesses/:bid/integrations/endpoints, PATCH|DELETE .../endpoints/:id,
 *  GET .../endpoints/:id/secret, POST .../endpoints/:id/rotate-secret
 *  GET .../integrations/deliveries, GET .../deliveries/:id, POST .../deliveries/:id/retry
 *  GET .../integrations/inbound-events
 *  GET|POST .../integrations/api-keys, POST .../api-keys/:id/revoke
 *  POST /integrations/inbound/:endpointId   (HMAC; use registerRawJsonParser in an encapsulated sub-plugin)
 *  GET|POST /external/bookings, GET|PATCH /external/bookings/:id   (X-Api-Key, Idempotency-Key)
 */
const integrationRoutes: FastifyPluginAsyncZod = async (app) => {
  void app;
};

export default integrationRoutes;
