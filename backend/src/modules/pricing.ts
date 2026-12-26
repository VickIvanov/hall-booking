import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

/**
 * Pricing (prefix /api/v1):
 *  GET|POST /businesses/:bid/price-rules, PATCH|DELETE /businesses/:bid/price-rules/:id
 *  GET|POST /businesses/:bid/duration-discounts, PATCH|DELETE /businesses/:bid/duration-discounts/:id
 *  GET|POST /businesses/:bid/promo-codes, PATCH|DELETE /businesses/:bid/promo-codes/:id
 *  POST /businesses/:bid/quote, POST /public/:slug/quote   QuoteBody → QuoteResponse
 */
const pricingRoutes: FastifyPluginAsyncZod = async (app) => {
  void app;
};

export default pricingRoutes;
