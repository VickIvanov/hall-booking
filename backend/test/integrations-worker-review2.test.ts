/**
 * Webhook delivery — regressions of review round 2: connection-pinned SSRF guard (DNS rebinding), fairness between
 * tenants (per-endpoint cap, continuous pool), paused endpoints parked out of the due scan, human error texts.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { PAUSED_UNTIL, purgeOldRecords } from '../src/modules/integrations/delivery';
import {
  BlockedDestinationError,
  guardedLookup,
  postWebhook,
  TransportTimeoutError,
} from '../src/lib/webhook-transport';
import { createWorker } from '../src/worker';
import { createTestContext, type TestContext } from './helpers';
import {
  makeBooking,
  makeWorker,
  resetWorkerState,
  setupIntegration,
  silentLogger,
} from './integrations-fixtures';

let ctx: TestContext;
let server: http.Server;
let port = 0;
const hits: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];

beforeAll(async () => {
  ctx = await createTestContext();
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      hits.push({ url: req.url ?? '', headers: req.headers, body });
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await ctx?.close();
});
beforeEach(async () => {
  hits.length = 0;
  await resetWorkerState(ctx.db);
});

describe('connection-pinned SSRF guard (lib/webhook-transport)', () => {
  it('the socket connects to the address the guard resolved — and refuses an internal one', async () => {
    let calls = 0;
    const resolve = async () => {
      calls += 1;
      return ['127.0.0.1'];
    };
    // A name that does not exist in real DNS: the request can only arrive through our lookup's answer.
    const url = `http://pinned.example.test:${port}/hook`;
    await expect(
      postWebhook(url, { headers: { 'x-a': '1' }, body: '{"n":1}', timeoutMs: 2000, resolve }),
    ).rejects.toBeInstanceOf(BlockedDestinationError);
    expect(hits).toHaveLength(0);

    calls = 0;
    const status = await postWebhook(url, {
      headers: { 'x-a': '1', 'content-type': 'application/json' },
      body: '{"n":2}',
      timeoutMs: 2000,
      resolve,
      allowInternal: true,
    });
    expect(status).toBe(204);
    expect(calls).toBe(1); // resolved exactly once — nothing re-resolves after the check
    expect(hits).toEqual([expect.objectContaining({ url: '/hook', body: '{"n":2}' })]);
    expect(hits[0]!.headers['x-a']).toBe('1');
  });

  it('a rebinding resolver gets exactly one question per attempt (no check-then-fetch double lookup)', async () => {
    const answers = [['127.0.0.1'], ['93.184.215.14']];
    let calls = 0;
    const resolve = async () => answers[Math.min(calls++, 1)]!;
    await expect(
      postWebhook(`http://rebind.example.test:${port}/x`, {
        headers: {},
        body: '{}',
        timeoutMs: 2000,
        resolve,
      }),
    ).rejects.toThrow('внутреннюю сеть');
    expect(calls).toBe(1);
    expect(hits).toHaveLength(0);
  });

  it('a hanging resolver is bounded by the attempt timeout', async () => {
    const started = Date.now();
    await expect(
      postWebhook(`http://slow-dns.example.test:${port}/x`, {
        headers: {},
        body: '{}',
        timeoutMs: 150,
        resolve: () => new Promise(() => {}),
      }),
    ).rejects.toBeInstanceOf(TransportTimeoutError);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('lookup answers both single-address and `all` callers with the checked addresses', async () => {
    const lookup = guardedLookup({
      resolve: async () => ['93.184.215.14', '2606:2800:220:1::1'],
      timeoutMs: 1000,
    });
    const one = await new Promise<unknown[]>((r) =>
      lookup('x.example.test', {}, (...args: unknown[]) => r(args)),
    );
    expect(one).toEqual([null, '93.184.215.14', 4]);
    const all = await new Promise<unknown[]>((r) =>
      lookup('x.example.test', { all: true }, (...args: unknown[]) => r(args)),
    );
    expect(all[1]).toEqual([
      { address: '93.184.215.14', family: 4 },
      { address: '2606:2800:220:1::1', family: 6 },
    ]);
    const mixed = guardedLookup({ resolve: async () => ['93.184.215.14', '10.0.0.1'], timeoutMs: 1000 });
    const err = await new Promise<unknown>((r) => mixed('x.example.test', {}, (e) => r(e)));
    expect(err).toBeInstanceOf(BlockedDestinationError);
  });

  it('the worker uses the pinned transport by default: internal answer → failed with a Russian reason', async () => {
    const s = await setupIntegration(ctx, { url: `http://rebind.example.test:${port}/hook` });
    await makeBooking(ctx.db, s.business, s.hall.id);
    const worker = createWorker({
      db: ctx.db,
      config: ctx.config,
      logger: silentLogger,
      resolveHost: async () => ['127.0.0.1'],
      housekeeping: false,
    });
    await worker.tick();
    const d = await ctx.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('endpoint_id', '=', s.endpoint.id)
      .executeTakeFirstOrThrow();
    expect(d).toMatchObject({ status: 'failed', last_error: 'Адрес указывает во внутреннюю сеть' });
    expect(hits).toHaveLength(0);

    // An operator-allowlisted internal target is delivered through the same transport.
    const allowed = await setupIntegration(ctx, { url: `http://127.0.0.1:${port}/webhooks/x` });
    await makeBooking(ctx.db, allowed.business, allowed.hall.id);
    const w2 = createWorker({
      db: ctx.db,
      config: { ...ctx.config, WEBHOOK_ALLOWED_URL_PREFIXES: `http://127.0.0.1:${port}/webhooks/` },
      logger: silentLogger,
      housekeeping: false,
    });
    await w2.tick();
    const ok = await ctx.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('endpoint_id', '=', allowed.endpoint.id)
      .executeTakeFirstOrThrow();
    expect(ok).toMatchObject({ status: 'delivered', last_status_code: 204 });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.headers['x-webhook-signature']).toMatch(/^sha256=/);
  });
});

/** fetch double: requests to `slowHost` hang until aborted; others answer 200. */
function hangingFetch(slowHost: string) {
  const delivered: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes(slowHost)) {
      await new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error)),
      );
    }
    delivered.push(url);
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return { fetch: fn, delivered };
}

describe('fairness between tenants', () => {
  it('a backlog behind one hanging endpoint does not delay another tenant (claimed in the same pass)', async () => {
    const a = await setupIntegration(ctx, { url: 'http://hang-a.test/hook' });
    for (let i = 0; i < 60; i += 1) await makeBooking(ctx.db, a.business, a.hall.id);
    const b = await setupIntegration(ctx, { url: 'http://fast-b.test/hook' });
    await makeBooking(ctx.db, b.business, b.hall.id);
    const { fetch, delivered } = hangingFetch('hang-a.test');
    const worker = makeWorker(ctx, { fetch, config: { WEBHOOK_TIMEOUT_MS: 200 } });
    const first = await worker.tick();
    expect(delivered).toEqual(['http://fast-b.test/hook']);
    // A gets at most a few attempts in flight, not the whole batch.
    expect(first.failed).toBeLessThanOrEqual(4);
    const bDelivery = await ctx.db
      .selectFrom('webhook_deliveries')
      .select('status')
      .where('endpoint_id', '=', b.endpoint.id)
      .executeTakeFirstOrThrow();
    expect(bDelivery.status).toBe('delivered');
  });

  it('continuous mode: a slot is refilled without waiting for slow attempts of the same pass', async () => {
    const a = await setupIntegration(ctx, { url: 'http://hang-pool.test/hook' });
    for (let i = 0; i < 4; i += 1) await makeBooking(ctx.db, a.business, a.hall.id);
    const { fetch, delivered } = hangingFetch('hang-pool.test');
    const worker = createWorker({
      db: ctx.db,
      config: { ...ctx.config, WEBHOOK_TIMEOUT_MS: 3000, WORKER_POLL_INTERVAL_MS: 20 },
      logger: silentLogger,
      fetch,
      resolveHost: async () => ['93.184.215.14'],
      housekeeping: false,
    });
    worker.start();
    try {
      // Wait until A's attempts are in flight, then a new event of another tenant arrives.
      for (let i = 0; i < 200; i += 1) {
        const leased = await ctx.db
          .selectFrom('webhook_deliveries')
          .select('id')
          .where('endpoint_id', '=', a.endpoint.id)
          .where('locked_until', 'is not', null)
          .execute();
        if (leased.length === 4) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const b = await setupIntegration(ctx, { url: 'http://fast-pool.test/hook' });
      const started = Date.now();
      await makeBooking(ctx.db, b.business, b.hall.id);
      for (let i = 0; i < 200 && !delivered.includes('http://fast-pool.test/hook'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(delivered).toContain('http://fast-pool.test/hook');
      // Well before A's hanging attempts time out (3 s): no per-pass barrier.
      expect(Date.now() - started).toBeLessThan(2500);
    } finally {
      await worker.stop();
    }
  });
});

describe('paused endpoints', () => {
  it('waiting deliveries are parked out of the due scan, resumed on re-enable, and given up after retention', async () => {
    const s = await setupIntegration(ctx, { url: 'http://paused.test/hook', is_active: false });
    const booking = await makeBooking(ctx.db, s.business, s.hall.id);
    const { fetch, delivered } = hangingFetch('never');
    const worker = makeWorker(ctx, { fetch });
    await worker.tick();
    const parked = await ctx.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('endpoint_id', '=', s.endpoint.id)
      .executeTakeFirstOrThrow();
    expect(parked).toMatchObject({ status: 'pending', attempts: 0 });
    expect(parked.next_attempt_at.getTime()).toBe(PAUSED_UNTIL.getTime());
    const log = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.deliveries(s.business.id)}?booking_id=${booking.id}`,
      headers: s.owner.headers,
    });
    expect(log.json().items[0]).toMatchObject({ status: 'pending', next_attempt_at: null });

    // Resume through the API → due now → delivered.
    const resume = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.endpoint(s.business.id, s.endpoint.id),
      headers: s.owner.headers,
      payload: { is_active: true },
    });
    expect(resume.statusCode, resume.body).toBe(200);
    await worker.tick();
    expect(delivered).toEqual(['http://paused.test/hook']);

    // Pause again: a new event is parked at once; a manual retry while paused stays parked.
    await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.endpoint(s.business.id, s.endpoint.id),
      headers: s.owner.headers,
      payload: { is_active: false },
    });
    const second = await makeBooking(ctx.db, s.business, s.hall.id);
    await worker.tick();
    const d2 = await ctx.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('aggregate_id', '=', second.id)
      .executeTakeFirstOrThrow();
    expect(d2.next_attempt_at.getTime()).toBe(PAUSED_UNTIL.getTime());
    const retry = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.deliveryRetry(s.business.id, d2.id),
      headers: s.owner.headers,
    });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json().next_attempt_at).toBeNull();

    // Retention: a backlog parked longer than RETENTION_DAYS is given up with a visible reason.
    await sql`update webhook_deliveries set created_at = now() - ${ctx.config.RETENTION_DAYS + 1} * interval '1 day'
      where id = ${d2.id}`.execute(ctx.db);
    const purged = await purgeOldRecords(ctx.db, new Date(), ctx.config.RETENTION_DAYS);
    expect(purged.pausedExpired).toBe(1);
    const dead = await ctx.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('id', '=', d2.id)
      .executeTakeFirstOrThrow();
    expect(dead).toMatchObject({
      status: 'dead',
      last_error: expect.stringMatching(/приостановлена дольше/),
    });
  });
});
