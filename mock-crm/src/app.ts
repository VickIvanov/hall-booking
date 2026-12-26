/**
 * Mock amoCRM — a stand-in external system for the integration demo (port 4000).
 *  POST /webhooks/hall-booking   receives our signed webhooks: failure injection → HMAC verify → dedupe by event id
 *  GET  /                         HTML page: received events, bookings as the CRM sees them, buttons that send signed
 *                                 inbound events («подтвердить», «отменить», ...) back to hall-booking
 *  JSON (tests / scripting):
 *    GET  /api/state              { config, stats, events, bookings, inbound }
 *    GET  /api/events             { items }
 *    GET  /api/config, POST /api/config { secret?, endpoint_id?, fail_next?, fail_status?, delay_ms? }
 *    POST /api/reset              clears events, stats and failure injection (keeps secret / endpoint id)
 *    POST /api/send-inbound       { type, booking_id | external_ref, status?, payment_status?, reason?, event_id?, repeat? }
 *  With `adminPassword` set (MOCK_CRM_ADMIN_PASSWORD), the UI and /api/* require HTTP Basic auth (any user name);
 *  the webhook receiver stays open — it authenticates every request by its HMAC signature.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { apiPaths, BookingStatus, PaymentStatus, WebhookPayload } from '@hb/shared';
import { signRequest, verifySignature, WEBHOOK_HEADERS } from '@hb/shared/webhook-signature';
import { MockState, type MockConfig } from './state';
import { renderUi } from './ui';

export interface MockCrmOptions {
  /** Base URL of our API for inbound calls, e.g. http://localhost:3000. */
  targetApiUrl: string;
  logger?: boolean;
  /** Initial config (e.g. secret / endpoint id from env). */
  config?: Partial<MockConfig>;
  /** Injectable for tests: transport for inbound calls and clock for signature checks. */
  fetch?: typeof fetch;
  now?: () => Date;
  /** Basic-auth password for the UI and /api/* (unset = open; bind the port to localhost then). */
  adminPassword?: string;
  /**
   * Re-read before handling each request: returns the current { secret, endpoint_id } link (e.g. from the file the
   * hall-booking seed writes), or null to keep the current config.
   */
  linkSource?: () => Promise<Partial<MockConfig> | null>;
}

export type MockCrm = FastifyInstance & { state: MockState };

export const WEBHOOK_PATH = '/webhooks/hall-booking';

const ConfigBody = z.object({
  secret: z.string().min(8).max(200).nullable().optional(),
  endpoint_id: z.uuid().nullable().optional(),
  fail_next: z.number().int().min(0).max(1000).optional(),
  fail_status: z.number().int().min(400).max(599).optional(),
  delay_ms: z.number().int().min(0).max(60_000).optional(),
});

const SendInboundBody = z
  .object({
    type: z.enum(['booking.status_changed', 'booking.cancelled']),
    booking_id: z.uuid().optional(),
    external_ref: z.string().min(1).max(200).optional(),
    status: BookingStatus.optional(),
    payment_status: PaymentStatus.optional(),
    reason: z.string().max(500).optional(),
    /** Reuse to demonstrate dedupe; generated when omitted. */
    event_id: z.string().min(1).max(200).optional(),
    /** Send the very same signed event N times (duplicate delivery demo). */
    repeat: z.number().int().min(1).max(5).default(1),
  })
  .refine((b) => b.booking_id != null || b.external_ref != null, {
    message: 'booking_id or external_ref required',
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export async function buildMockCrm(opts: MockCrmOptions): Promise<MockCrm> {
  const app = Fastify({ logger: opts.logger ?? false });
  const state = new MockState(opts.config);
  const now = opts.now ?? (() => new Date());
  const doFetch = opts.fetch ?? globalThis.fetch;
  const target = opts.targetApiUrl.replace(/\/+$/, '');

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof z.ZodError) {
      return reply
        .status(400)
        .send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid body', details: err.issues } });
    }
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    return reply
      .status(status)
      .send({ error: { code: status === 500 ? 'INTERNAL' : 'BAD_REQUEST', message: err.message } });
  });

  app.get('/health', async () => ({ ok: true, target }));

  if (opts.linkSource) {
    const source = opts.linkSource;
    app.addHook('onRequest', async () => {
      const link = await source().catch(() => null);
      if (link?.secret) state.config.secret = link.secret;
      if (link?.endpoint_id) state.config.endpoint_id = link.endpoint_id;
    });
  }

  if (opts.adminPassword) {
    const expected = Buffer.from(opts.adminPassword);
    app.addHook('onRequest', async (req, reply) => {
      const path = req.url.split('?')[0] ?? '';
      if (path === WEBHOOK_PATH || path === '/health') return;
      const m = /^Basic (.+)$/i.exec(req.headers.authorization ?? '');
      const password = m ? Buffer.from(m[1]!, 'base64').toString('utf8').split(':').slice(1).join(':') : '';
      const given = Buffer.from(password);
      if (given.length === expected.length && timingSafeEqual(given, expected)) return;
      return reply
        .status(401)
        .header('www-authenticate', 'Basic realm="mock-crm", charset="UTF-8"')
        .send({ error: { code: 'UNAUTHORIZED', message: 'Mock CRM admin password required' } });
    });
  }

  // ── Webhook receiver. Needs the exact raw body for HMAC → own JSON parser in an encapsulated context.
  await app.register(async (hook) => {
    hook.removeContentTypeParser('application/json');
    hook.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) =>
      done(null, body),
    );

    hook.post(WEBHOOK_PATH, async (req, reply) => {
      const raw = typeof req.body === 'string' ? req.body : '';
      state.stats.requests += 1;
      if (state.config.delay_ms > 0) await sleep(state.config.delay_ms);
      if (state.config.fail_next > 0) {
        state.config.fail_next -= 1;
        state.stats.injected_failures += 1;
        return reply.status(state.config.fail_status).send({ error: 'injected failure' });
      }
      if (!state.config.secret) {
        state.stats.rejected_signature += 1;
        return reply.status(401).send({ error: 'secret is not configured in mock CRM' });
      }
      const verdict = verifySignature({
        secret: state.config.secret,
        rawBody: raw,
        timestamp: firstHeader(req.headers[WEBHOOK_HEADERS.timestamp]),
        signature: firstHeader(req.headers[WEBHOOK_HEADERS.signature]),
        nowSec: Math.floor(now().getTime() / 1000),
      });
      if (!verdict.ok) {
        state.stats.rejected_signature += 1;
        return reply.status(401).send({ error: `invalid signature (${verdict.reason})` });
      }
      let payload: WebhookPayload;
      try {
        payload = WebhookPayload.parse(JSON.parse(raw));
      } catch {
        state.stats.rejected_payload += 1;
        return reply.status(400).send({ error: 'invalid payload' });
      }
      const headerId = firstHeader(req.headers[WEBHOOK_HEADERS.id]);
      if (headerId !== undefined && headerId !== payload.id) {
        state.stats.rejected_payload += 1;
        return reply.status(400).send({ error: 'X-Webhook-Id does not match payload id' });
      }
      const fresh = state.receive(payload, now().toISOString());
      return reply.status(200).send({ ok: true, duplicate: !fresh });
    });
  });

  // ── JSON API for tests and the UI.
  app.get('/api/state', async () => ({
    config: state.publicConfig(),
    stats: state.stats,
    events: state.listEvents(),
    bookings: state.listBookings(),
    inbound: state.inbound,
    target,
  }));
  app.get('/api/events', async () => ({ items: state.listEvents() }));
  app.get('/api/config', async () => state.publicConfig());
  app.post('/api/config', async (req) => {
    const body = ConfigBody.parse(req.body ?? {});
    state.config = {
      ...state.config,
      ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)),
    };
    return state.publicConfig();
  });
  app.post('/api/reset', async () => {
    state.reset();
    return { ok: true };
  });

  app.post('/api/send-inbound', async (req, reply) => {
    const body = SendInboundBody.parse(req.body ?? {});
    const { secret, endpoint_id } = state.config;
    if (!secret || !endpoint_id) {
      return reply
        .status(409)
        .send({ error: { code: 'NOT_CONFIGURED', message: 'Укажите secret и endpoint_id в настройках' } });
    }
    const eventId = body.event_id ?? `crm-${randomUUID()}`;
    const event = {
      event_id: eventId,
      type: body.type,
      ...(body.booking_id !== undefined && { booking_id: body.booking_id }),
      ...(body.external_ref !== undefined && { external_ref: body.external_ref }),
      ...(body.status !== undefined && { status: body.status }),
      ...(body.payment_status !== undefined && { payment_status: body.payment_status }),
      ...(body.reason !== undefined && { reason: body.reason }),
      occurred_at: now().toISOString(),
    };
    const rawBody = JSON.stringify(event);
    const url = `${target}${apiPaths.inbound(endpoint_id)}`;
    const responses: { status: number; body: unknown }[] = [];
    for (let i = 1; i <= body.repeat; i += 1) {
      const headers = signRequest({
        secret,
        id: eventId,
        event: body.type,
        rawBody,
        nowSec: Math.floor(now().getTime() / 1000),
      });
      let status = 0;
      let resBody: unknown;
      try {
        const res = await doFetch(url, { method: 'POST', headers: { ...headers }, body: rawBody });
        status = res.status;
        const text = await res.text();
        try {
          resBody = JSON.parse(text);
        } catch {
          resBody = text;
        }
      } catch (err) {
        resBody = { error: err instanceof Error ? err.message : String(err) };
      }
      responses.push({ status, body: resBody });
      state.logInbound({
        at: now().toISOString(),
        event_id: eventId,
        type: body.type,
        booking_id: body.booking_id ?? null,
        request_no: i,
        status,
        response: resBody,
      });
    }
    return { event_id: eventId, url, responses };
  });

  app.get('/', async (_req, reply) => reply.type('text/html; charset=utf-8').send(renderUi()));

  app.decorate('state', state);
  await app.ready();
  return app as unknown as MockCrm;
}
