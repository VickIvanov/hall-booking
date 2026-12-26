/**
 * Mock amoCRM — a stand-in external system for the integration demo (port 4000).
 *  POST /webhooks/hall-booking   receives our signed webhooks: failure injection → HMAC verify → dedupe by event id
 *  GET  /                         HTML page: received events, bookings as the CRM sees them, buttons that send signed
 *                                 inbound events («подтвердить», «отменить», ...) back to hall-booking
 *  JSON (tests / scripting):
 *    GET  /api/state              { config, stats, events, bookings, inbound }
 *    GET  /api/events             { items }
 *    GET  /api/config, POST /api/config { secret?, endpoint_id?, fail_next?, fail_status?, delay_ms? }
 *                                 secret + endpoint_id adds that link (or replaces its secret) and makes it active
 *    POST /api/reset              clears events, stats and failure injection (keeps the links)
 *    POST /api/send-inbound       { type, booking_id | external_ref, endpoint_id?, status?, payment_status?, reason?,
 *                                   event_id?, repeat? } — sent through endpoint_id, else the link that delivered the
 *                                   booking, else the active link
 *  Links: one mock CRM can serve several hall-booking endpoints (e.g. the seeded demo business and a business a
 *  reviewer registers): a webhook is accepted when any known secret verifies it.
 *  With `basePath` (MOCK_CRM_BASE_PATH, e.g. /crm) every route above lives under that prefix (/crm/, /crm/api/state,
 *  /crm/webhooks/hall-booking, /crm/health) and the UI calls its API under it — for a deployment where one public
 *  origin routes /crm/ to the mock (the single-container Render image). GET /crm redirects to /crm/.
 *  With `adminPassword` set (MOCK_CRM_ADMIN_PASSWORD), the UI and /api/* require HTTP Basic auth (any user name);
 *  the webhook receiver stays open — it authenticates every request by its HMAC signature.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { apiPaths, BookingStatus, PaymentStatus, WebhookPayload } from '@hb/shared';
import { signRequest, verifySignature, WEBHOOK_HEADERS } from '@hb/shared/webhook-signature';
import { MockState, type MockConfig, type MockLink } from './state';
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
   * Seeded link (e.g. from the file the hall-booking seed writes), polled before requests: returns { secret,
   * endpoint_id } or null. It is only a starting value: a link is added when the source yields a new value (start,
   * re-seed, rotated secret) and becomes active only while the user has not chosen another link via POST /api/config.
   */
  linkSource?: () => Promise<Partial<MockConfig> | null>;
  /** Path prefix of every route and of the UI's API calls, e.g. '/crm' (default '' = served at the root). */
  basePath?: string;
}

/** '' or '/a/b' (leading slash, no trailing slash); refuses anything that is not a plain path. */
export function normalizeBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (trimmed === '') return '';
  const p = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const plain = /^(\/[A-Za-z0-9._~-]+)+$/.test(p) && !p.split('/').some((seg) => /^\.+$/.test(seg));
  if (!plain) throw new Error(`Invalid mock CRM base path: ${raw}`);
  return p;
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
    /** Link to send through (must be known); default: the link that delivered the booking, else the active one. */
    endpoint_id: z.uuid().optional(),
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
  const base = normalizeBasePath(opts.basePath);
  const state = new MockState(opts.config);
  const now = opts.now ?? (() => new Date());
  const doFetch = opts.fetch ?? globalThis.fetch;
  const target = opts.targetApiUrl.replace(/\/+$/, '');
  /** Set once a link is chosen through POST /api/config — the seed then never takes the active slot back. */
  let userChoseLink = false;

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

  if (opts.linkSource) {
    const source = opts.linkSource;
    /** Last value seen from the source: only a change is applied, never on top of a user's choice. */
    let seeded: MockLink | null = null;
    const applySeed = async () => {
      const link = await source().catch(() => null);
      if (!link?.secret || !link.endpoint_id) return;
      if (seeded && seeded.secret === link.secret && seeded.endpoint_id === link.endpoint_id) return;
      // Active link still the seeded one (or none) → follow the seed; a link chosen by the user stays active.
      // Same endpoint (re-seed / rotated secret) is always refreshed.
      const followSeed =
        state.config.endpoint_id === null ||
        state.config.endpoint_id === link.endpoint_id ||
        (!userChoseLink && seeded !== null && state.config.endpoint_id === seeded.endpoint_id);
      seeded = { secret: link.secret, endpoint_id: link.endpoint_id };
      state.upsertLink(seeded, followSeed);
    };
    await applySeed();
    app.addHook('onRequest', applySeed);
  }

  if (opts.adminPassword) {
    const expected = Buffer.from(opts.adminPassword);
    app.addHook('onRequest', async (req, reply) => {
      const path = req.url.split('?')[0] ?? '';
      if (path === `${base}${WEBHOOK_PATH}` || path === `${base}/health`) return;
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

  // Every route lives under the base path (none by default).
  await app.register(
    async (scope) => {
      scope.get('/health', async () => ({ ok: true, target }));

      // ── Webhook receiver. Needs the exact raw body for HMAC → own JSON parser in an encapsulated context.
      await scope.register(async (hook) => {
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
          const candidates = state.candidateSecrets();
          if (candidates.length === 0) {
            state.stats.rejected_signature += 1;
            return reply.status(401).send({ error: 'secret is not configured in mock CRM' });
          }
          // Any known link may have sent it: the first secret that verifies the signature identifies the link.
          let matched: (typeof candidates)[number] | null = null;
          let reason = '';
          for (const c of candidates) {
            const verdict = verifySignature({
              secret: c.secret,
              rawBody: raw,
              timestamp: firstHeader(req.headers[WEBHOOK_HEADERS.timestamp]),
              signature: firstHeader(req.headers[WEBHOOK_HEADERS.signature]),
              nowSec: Math.floor(now().getTime() / 1000),
            });
            if (verdict.ok) {
              matched = c;
              break;
            }
            reason ||= verdict.reason;
          }
          if (!matched) {
            state.stats.rejected_signature += 1;
            return reply.status(401).send({ error: `invalid signature (${reason})` });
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
          const fresh = state.receive(payload, now().toISOString(), matched.endpoint_id);
          return reply.status(200).send({ ok: true, duplicate: !fresh });
        });
      });

      // ── JSON API for tests and the UI.
      scope.get('/api/state', async () => ({
        config: state.publicConfig(),
        stats: state.stats,
        events: state.listEvents(),
        bookings: state.listBookings(),
        inbound: state.inbound,
        target,
      }));
      scope.get('/api/events', async () => ({ items: state.listEvents() }));
      scope.get('/api/config', async () => state.publicConfig());
      scope.post('/api/config', async (req) => {
        const body = ConfigBody.parse(req.body ?? {});
        const { secret, endpoint_id, ...rest } = body;
        state.config = {
          ...state.config,
          ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
        };
        if (secret !== undefined || endpoint_id !== undefined) {
          userChoseLink = true;
          const nextId = endpoint_id !== undefined ? endpoint_id : state.config.endpoint_id;
          // Choosing a known endpoint without a secret switches to that link.
          const nextSecret =
            secret !== undefined
              ? secret
              : nextId && state.links.has(nextId)
                ? state.links.get(nextId)!
                : state.config.secret;
          state.config.endpoint_id = nextId;
          state.config.secret = nextSecret;
          if (nextId && nextSecret) state.upsertLink({ endpoint_id: nextId, secret: nextSecret }, true);
          // secret: null disconnects the active link (its webhooks are rejected from now on).
          else if (secret === null && nextId) state.links.delete(nextId);
        }
        return state.publicConfig();
      });
      scope.post('/api/reset', async () => {
        state.reset();
        return { ok: true };
      });

      scope.post('/api/send-inbound', async (req, reply) => {
        const body = SendInboundBody.parse(req.body ?? {});
        const viaBooking = body.booking_id ? state.bookings.get(body.booking_id)?.endpoint_id : null;
        const link =
          state.linkFor(body.endpoint_id ?? viaBooking ?? null) ??
          (body.endpoint_id ? null : state.linkFor(null));
        if (!link) {
          return reply.status(409).send({
            error: body.endpoint_id
              ? { code: 'UNKNOWN_LINK', message: 'Это подключение не настроено в мок CRM' }
              : { code: 'NOT_CONFIGURED', message: 'Укажите secret и endpoint_id в настройках' },
          });
        }
        const { secret, endpoint_id } = link;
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
        const responses: { status: number; body: unknown; replayed: boolean }[] = [];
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
          let replayed = false;
          try {
            const res = await doFetch(url, { method: 'POST', headers: { ...headers }, body: rawBody });
            status = res.status;
            replayed = res.headers.get('idempotent-replayed') === 'true';
            const text = await res.text();
            try {
              resBody = JSON.parse(text);
            } catch {
              resBody = text;
            }
          } catch (err) {
            resBody = { error: err instanceof Error ? err.message : String(err) };
          }
          responses.push({ status, body: resBody, replayed });
          state.logInbound({
            at: now().toISOString(),
            endpoint_id,
            event_id: eventId,
            type: body.type,
            booking_id: body.booking_id ?? null,
            request_no: i,
            status,
            response: resBody,
            replayed,
          });
        }
        return { event_id: eventId, endpoint_id, url, responses };
      });

      scope.get('/', { prefixTrailingSlash: base ? 'slash' : 'both' }, async (_req, reply) =>
        reply.type('text/html; charset=utf-8').send(renderUi({ basePath: base })),
      );
    },
    { prefix: base },
  );
  // /crm → /crm/ (relative Location: correct behind any proxy / scheme).
  if (base) app.get(base, async (_req, reply) => reply.redirect(`${base}/`, 301));

  app.decorate('state', state);
  await app.ready();
  return app as unknown as MockCrm;
}
