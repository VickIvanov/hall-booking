import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

/**
 * Bookings (prefix /api/v1):
 *  Admin:  GET|POST /businesses/:bid/bookings, GET|PATCH /businesses/:bid/bookings/:id,
 *          POST /businesses/:bid/bookings/:id/cancel, PATCH /businesses/:bid/bookings/:id/payment-status,
 *          GET /businesses/:bid/availability,
 *          POST /businesses/:bid/series, GET /businesses/:bid/series/:id, POST /businesses/:bid/series/:id/cancel
 *  Public: GET /public/:slug, GET /public/:slug/availability, POST /public/:slug/bookings (requireAuth)
 *  Client: GET /me/bookings, POST /me/bookings/:id/cancel (requireAuth)
 * Every create/update/cancel emits an outbox event via emitEvent(trx, ...) in the same transaction.
 */
const bookingRoutes: FastifyPluginAsyncZod = async (app) => {
  void app;
};

export default bookingRoutes;
