/** Fixtures for the integration test files (webhooks worker, inbound, external API, mock CRM round-trip). */
import pino from 'pino';
import { signRequest } from '@hb/shared/webhook-signature';
import { apiPaths, type WebhookPayload } from '@hb/shared';
import type { Config } from '../src/config';
import type { Db } from '../src/db/index';
import type { Booking } from '../src/db/types';
import { withTx } from '../src/lib/tx';
import { cancelBooking, createBooking, updateBooking } from '../src/modules/bookings/service';
import type { ResolveHost } from '../src/lib/url-guard';
import { createWorker, type Worker } from '../src/worker';
import { createBusiness, createHall, createUser, type TestContext } from './helpers';

export const SECRET = 'whsec_test_secret_0123456789abcdef';
export const silentLogger = pino({ level: 'silent' });

export async function setupIntegration(
  ctx: TestContext,
  endpoint: { url?: string; event_types?: string[]; is_active?: boolean; secret?: string } = {},
) {
  const owner = await createUser(ctx.db);
  const { business, location } = await createBusiness(ctx.db, owner.user.id);
  const hall = await createHall(ctx.db, business, location, { base_price_per_hour: 100000 });
  const ep = await ctx.db
    .insertInto('integration_endpoints')
    .values({
      business_id: business.id,
      name: 'CRM',
      url: endpoint.url ?? 'http://crm.test/webhooks',
      secret: endpoint.secret ?? SECRET,
      event_types: (endpoint.event_types ?? ['booking.created', 'booking.updated', 'booking.cancelled']) as (
        'booking.created' | 'booking.updated' | 'booking.cancelled'
      )[],
      is_active: endpoint.is_active ?? true,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return { owner, business, location, hall, endpoint: ep };
}

let slot = 0;
/** A fresh future 1h slot (Moscow 10:00–11:00 on a distinct day) so bookings never collide. */
export function nextSlot(): { start: Date; end: Date } {
  slot += 1;
  const day = new Date(Date.UTC(2031, 0, 1) + slot * 24 * 3600 * 1000).toISOString().slice(0, 10);
  return { start: new Date(`${day}T10:00:00+03:00`), end: new Date(`${day}T11:00:00+03:00`) };
}

export async function makeBooking(
  db: Db,
  business: { id: string; timezone: string },
  hallId: string,
  extra: { externalRef?: string; status?: 'pending' | 'confirmed' } = {},
): Promise<Booking> {
  const { start, end } = nextSlot();
  return withTx(db, (trx) =>
    createBooking(trx, {
      business,
      hallId,
      start,
      end,
      clientName: 'Клиент',
      clientPhone: '+79990001122',
      source: 'admin',
      externalRef: extra.externalRef ?? null,
      status: extra.status,
      now: new Date(),
    }),
  );
}

export async function editComment(
  db: Db,
  business: { id: string; timezone: string },
  id: string,
  comment: string,
) {
  return withTx(db, (trx) =>
    updateBooking(trx, {
      business,
      bookingId: id,
      expectedVersion: undefined,
      patch: { comment },
      source: 'admin',
      now: new Date(),
    }),
  );
}

export async function cancel(db: Db, business: { id: string; timezone: string }, id: string) {
  return withTx(db, (trx) =>
    cancelBooking(trx, {
      business,
      bookingId: id,
      reason: 'test',
      cancelledBy: 'admin',
      source: 'admin',
      now: new Date(),
    }),
  );
}

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  payload: WebhookPayload;
}

/** Programmable fetch double: `responder` decides the status per request (default 200). */
export function fakeFetch(
  responder: (req: RecordedRequest, n: number) => number | Promise<number> = () => 200,
) {
  const requests: RecordedRequest[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const body = String(init?.body ?? '');
    const req: RecordedRequest = {
      url: String(input),
      headers,
      body,
      payload: JSON.parse(body) as WebhookPayload,
    };
    requests.push(req);
    const status = await responder(req, requests.length);
    return new Response(status === 204 ? null : JSON.stringify({ ok: status < 300 }), { status });
  }) as typeof fetch;
  return { fetch: fn, requests };
}

/** Test DNS: every name resolves to a public documentation-free address unless a test overrides it. */
export const publicDns: ResolveHost = async () => ['93.184.215.14'];

export function makeWorker(
  ctx: { db: Db; config: Config },
  deps: {
    fetch: typeof fetch;
    now?: () => Date;
    random?: () => number;
    config?: Partial<Config>;
    resolveHost?: ResolveHost;
  },
): Worker {
  return createWorker({
    db: ctx.db,
    config: { ...ctx.config, ...deps.config },
    logger: silentLogger,
    fetch: deps.fetch,
    now: deps.now,
    random: deps.random ?? (() => 0.5),
    resolveHost: deps.resolveHost ?? publicDns,
    // Retention runs on the worker clock, which tests move years ahead — it would purge the test's own rows.
    housekeeping: false,
  });
}

/** Builds a signed inbound request for app.inject. */
export function signedInbound(
  endpointId: string,
  body: Record<string, unknown>,
  opts: { secret?: string; nowSec?: number; raw?: string } = {},
) {
  const rawBody = opts.raw ?? JSON.stringify(body);
  const headers = signRequest({
    secret: opts.secret ?? SECRET,
    id: String(body.event_id ?? 'x'),
    event: String(body.type ?? 'x'),
    rawBody,
    nowSec: opts.nowSec,
  });
  return {
    method: 'POST' as const,
    url: apiPaths.inbound(endpointId),
    headers: { ...headers } as Record<string, string>,
    payload: rawBody,
  };
}

/** Deletes everything worker-related so a test starts from an empty outbox. */
export async function drainOutbox(db: Db) {
  await db
    .updateTable('outbox_events')
    .set({ dispatched_at: new Date() })
    .where('dispatched_at', 'is', null)
    .execute();
}

/** Isolates worker tests inside one test database: nothing left from earlier tests is pending. */
export async function resetWorkerState(db: Db) {
  await drainOutbox(db);
  await db
    .updateTable('webhook_deliveries')
    .set({ status: 'dead' })
    .where('status', 'in', ['pending', 'failed'])
    .execute();
}

/** Ticks until a tick does nothing (bounded). */
export async function runUntilIdle(worker: Worker, max = 30) {
  for (let i = 0; i < max; i += 1) {
    const r = await worker.tick();
    if (r.dispatched + r.delivered + r.failed + r.dead + r.lost === 0) return;
  }
  throw new Error('worker did not become idle');
}

/** fetch → app.inject adapter (talk to an in-process Fastify app as if over HTTP). */
export function injectFetch(app: {
  inject: (opts: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    payload?: string;
  }) => Promise<{ statusCode: number; body: string; headers: Record<string, unknown> }>;
}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const res = await app.inject({
      method: init?.method ?? 'GET',
      url: u.pathname + u.search,
      headers: (init?.headers ?? {}) as Record<string, string>,
      payload: init?.body === undefined || init.body === null ? undefined : String(init.body),
    });
    const noBody = res.statusCode === 204 || res.statusCode === 304;
    const headers = new Headers({ 'content-type': 'application/json' });
    for (const [k, v] of Object.entries(res.headers)) {
      if (typeof v === 'string' || typeof v === 'number') headers.set(k, String(v));
    }
    return new Response(noBody ? null : res.body, { status: res.statusCode, headers });
  }) as typeof fetch;
}
