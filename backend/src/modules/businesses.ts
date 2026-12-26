import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

/**
 * Businesses (prefix /api/v1; all /businesses/:bid/* use preHandler: app.requireBusiness):
 *  POST /businesses, GET /businesses, GET /businesses/slug-check
 *  GET|PATCH /businesses/:bid                         (settings)
 *  GET|POST /businesses/:bid/locations, PATCH|DELETE /businesses/:bid/locations/:id
 *  GET|POST /businesses/:bid/halls, GET|PATCH|DELETE /businesses/:bid/halls/:id
 *  PUT /businesses/:bid/halls/:id/working-hours
 *  GET /businesses/:bid/analytics
 */
const businessRoutes: FastifyPluginAsyncZod = async (app) => {
  void app;
};

export default businessRoutes;
