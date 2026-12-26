/**
 * Mock amoCRM. Owner: integrations. Planned surface (port 4000):
 *  POST /webhooks/hall-booking   receive our signed webhooks: verify HMAC (secret from config/registration),
 *                                dedupe by X-Webhook-Id, store in memory; honors failure-injection settings
 *  GET  /                         HTML page listing received events with buttons «сменить статус» / «отменить»
 *                                 that send signed inbound events to {TARGET_API_URL}/api/v1/integrations/inbound/:endpointId
 *  JSON for tests: GET /api/events, POST /api/config {fail_next, delay_ms, secret, endpoint_id}, POST /api/reset,
 *                  POST /api/send-inbound
 */
import Fastify, { type FastifyInstance } from 'fastify';

export interface MockCrmOptions {
  /** Base URL of our API for inbound calls, e.g. http://localhost:3000. */
  targetApiUrl: string;
  logger?: boolean;
}

export async function buildMockCrm(opts: MockCrmOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false });
  app.get('/health', async () => ({ ok: true, target: opts.targetApiUrl }));
  await app.ready();
  return app;
}
