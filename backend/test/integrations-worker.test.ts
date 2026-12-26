import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiPaths, WebhookPayload } from '@hb/shared';
import { verifySignature } from '@hb/shared/webhook-signature';
import {
  claimDueDeliveries,
  computeBackoffMs,
  dispatchOutbox,
  LOST_LEASE_ERROR,
  MAX_BACKOFF_MS,
  purgeOldRecords,
} from '../src/modules/integrations/delivery';
import { createTestContext, type TestContext } from './helpers';
import {
  cancel,
  editComment,
  fakeFetch,
  makeBooking,
  makeWorker,
  resetWorkerState,
  runUntilIdle,
  SECRET,
  setupIntegration,
} from './integrations-fixtures';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});
beforeEach(async () => {
  await resetWorkerState(ctx.db);
});

async function deliveriesOf(endpointId: string) {
  return ctx.db
    .selectFrom('webhook_deliveries')
    .selectAll()
    .where('endpoint_id', '=', endpointId)
    .orderBy('event_seq')
    .execute();
}

describe('computeBackoffMs', () => {
  it('doubles per attempt with ±20% jitter and a cap', () => {
    expect(computeBackoffMs(1, 10_000, () => 0.5)).toBe(10_000);
    expect(computeBackoffMs(2, 10_000, () => 0.5)).toBe(20_000);
    expect(computeBackoffMs(4, 10_000, () => 0.5)).toBe(80_000);
    expect(computeBackoffMs(1, 10_000, () => 0)).toBe(8_000);
    expect(computeBackoffMs(1, 10_000, () => 1)).toBe(12_000);
    expect(computeBackoffMs(40, 10_000, () => 0.5)).toBe(MAX_BACKOFF_MS);
  });
});

describe('webhook worker', () => {
  it('fans out to subscribed active endpoints with signed, schema-valid payloads in order', async () => {
    const s = await setupIntegration(ctx);
    const onlyCancel = await ctx.db
      .insertInto('integration_endpoints')
      .values({
        business_id: s.business.id,
        name: 'only cancel',
        url: 'http://other.test/hook',
        secret: 'whsec_other_secret_value',
        event_types: ['booking.cancelled'],
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const inactive = await ctx.db
      .insertInto('integration_endpoints')
      .values({
        business_id: s.business.id,
        name: 'off',
        url: 'http://off.test/hook',
        secret: 'whsec_off_secret_value_',
        is_active: false,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const booking = await makeBooking(ctx.db, s.business, s.hall.id);
    await editComment(ctx.db, s.business, booking.id, 'комментарий');
    await cancel(ctx.db, s.business, booking.id);

    const { fetch, requests } = fakeFetch();
    await runUntilIdle(makeWorker(ctx, { fetch }));

    const toMain = requests.filter((r) => r.url === 'http://crm.test/webhooks');
    expect(toMain.map((r) => r.payload.type)).toEqual([
      'booking.created',
      'booking.updated',
      'booking.cancelled',
    ]);
    expect(requests.filter((r) => r.url === 'http://other.test/hook').map((r) => r.payload.type)).toEqual([
      'booking.cancelled',
    ]);
    expect(requests.some((r) => r.url === 'http://off.test/hook')).toBe(false);
    // A paused endpoint does not lose events: they wait, in order, until it is re-enabled.
    const waiting = await deliveriesOf(inactive.id);
    expect(waiting.map((d) => [d.event_type, d.status, d.attempts])).toEqual([
      ['booking.created', 'pending', 0],
      ['booking.updated', 'pending', 0],
      ['booking.cancelled', 'pending', 0],
    ]);

    for (const r of toMain) {
      expect(WebhookPayload.parse(r.payload)).toBeTruthy();
      expect(r.headers['x-webhook-id']).toBe(r.payload.id);
      expect(r.headers['x-webhook-event']).toBe(r.payload.type);
      expect(r.headers['content-type']).toBe('application/json');
      expect(
        verifySignature({
          secret: SECRET,
          rawBody: r.body,
          timestamp: r.headers['x-webhook-timestamp'],
          signature: r.headers['x-webhook-signature'],
        }),
      ).toEqual({ ok: true });
      // A wrong secret must not verify.
      expect(
        verifySignature({
          secret: 'whsec_wrong',
          rawBody: r.body,
          timestamp: r.headers['x-webhook-timestamp'],
          signature: r.headers['x-webhook-signature'],
        }).ok,
      ).toBe(false);
      expect(r.payload.business_id).toBe(s.business.id);
      expect(r.payload.data.booking.id).toBe(booking.id);
      expect(r.payload.source).toBe('admin');
      expect('price_breakdown' in r.payload.data.booking).toBe(false);
    }
    expect(toMain[1]!.payload.data.previous).toEqual({ comment: null });
    expect(toMain[2]!.payload.data.booking.status).toBe('cancelled');
    expect(toMain[2]!.payload.data.previous).toMatchObject({ status: 'confirmed' });

    const ds = await deliveriesOf(s.endpoint.id);
    expect(ds.map((d) => [d.status, d.attempts, d.last_status_code])).toEqual([
      ['delivered', 1, 200],
      ['delivered', 1, 200],
      ['delivered', 1, 200],
    ]);
    expect(ds.every((d) => d.delivered_at !== null)).toBe(true);
    expect((await deliveriesOf(onlyCancel.id)).map((d) => d.event_type)).toEqual(['booking.cancelled']);

    // Every outbox event is marked dispatched; re-running is a no-op (idempotent fan-out).
    const undispatched = await ctx.db
      .selectFrom('outbox_events')
      .select('id')
      .where('dispatched_at', 'is', null)
      .execute();
    expect(undispatched).toHaveLength(0);
    const again = await makeWorker(ctx, { fetch }).tick();
    expect(again).toEqual({ dispatched: 0, delivered: 0, failed: 0, dead: 0, lost: 0 });

    await ctx.db
      .updateTable('integration_endpoints')
      .set({ is_active: true })
      .where('id', '=', inactive.id)
      .execute();
    await runUntilIdle(makeWorker(ctx, { fetch }));
    expect(requests.filter((r) => r.url === 'http://off.test/hook').map((r) => r.payload.type)).toEqual([
      'booking.created',
      'booking.updated',
      'booking.cancelled',
    ]);
  });

  it('retries failures with exponential backoff, then delivers', async () => {
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    let now = new Date('2031-06-01T00:00:00Z');
    const { fetch, requests } = fakeFetch((_r, n) => (n <= 2 ? 503 : 200));
    const worker = makeWorker(ctx, { fetch, now: () => now });

    expect(await worker.tick()).toMatchObject({ dispatched: 1, failed: 1 });
    let [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'failed', attempts: 1, last_status_code: 503 });
    // Only the status: response bodies of the tenant's target never reach the (tenant-visible) log.
    expect(d!.last_error).toBe('HTTP 503');
    expect(d!.next_attempt_at.getTime() - now.getTime()).toBe(10_000); // base · 2^0, jitter factor 1.0

    // Not due yet → nothing happens.
    expect(await worker.tick()).toEqual({ dispatched: 0, delivered: 0, failed: 0, dead: 0, lost: 0 });

    now = new Date(now.getTime() + 10_000);
    expect(await worker.tick()).toMatchObject({ failed: 1 });
    [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'failed', attempts: 2 });
    expect(d!.next_attempt_at.getTime() - now.getTime()).toBe(20_000);

    now = new Date(now.getTime() + 20_000);
    expect(await worker.tick()).toMatchObject({ delivered: 1 });
    [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'delivered', attempts: 3, last_status_code: 200, last_error: null });
    // Same event id and byte-identical body on every attempt (consumer dedupes on it).
    expect(new Set(requests.map((r) => r.headers['x-webhook-id'])).size).toBe(1);
    expect(new Set(requests.map((r) => r.body)).size).toBe(1);
  });

  it('marks a delivery dead after max attempts; manual retry re-sends it', async () => {
    const s = await setupIntegration(ctx);
    const booking = await makeBooking(ctx.db, s.business, s.hall.id);
    let now = new Date('2031-07-01T00:00:00Z');
    let healthy = false;
    const { fetch, requests } = fakeFetch(() => (healthy ? 200 : 500));
    const worker = makeWorker(ctx, { fetch, now: () => now, config: { WEBHOOK_MAX_ATTEMPTS: 3 } });

    for (let i = 0; i < 3; i += 1) {
      await worker.tick();
      now = new Date(now.getTime() + 3_600_000);
    }
    let [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'dead', attempts: 3 });
    await worker.tick();
    expect(requests).toHaveLength(3); // dead → no more automatic attempts

    // Delivery log shows it; manual retry via API.
    const list = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.deliveries(s.business.id)}?status=dead&booking_id=${booking.id}`,
      headers: s.owner.headers,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);
    expect(list.json().items[0]).toMatchObject({ id: d!.id, status: 'dead', next_attempt_at: null });

    healthy = true;
    const retry = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.deliveryRetry(s.business.id, d!.id),
      headers: s.owner.headers,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().status).toBe('pending');
    // The API used the real clock; make the worker clock catch up.
    now = new Date(Math.max(now.getTime(), Date.now()) + 1000);
    expect(await worker.tick()).toMatchObject({ delivered: 1 });
    [d] = await deliveriesOf(s.endpoint.id);
    // fresh retry budget; the attempts before the retry are still counted
    expect(d).toMatchObject({
      status: 'delivered',
      attempts: 1,
      total_attempts: 4,
      manual_retries: 1,
      replay: true,
    });
    expect(requests.at(-1)!.headers['x-webhook-replay']).toBe('1');
    expect(requests.slice(0, 3).every((r) => r.headers['x-webhook-replay'] === undefined)).toBe(true);

    const again = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.deliveryRetry(s.business.id, d!.id),
      headers: s.owner.headers,
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('INVALID_TRANSITION');
  });

  it('a manual retry of a dead delivery gets a fresh retry budget with backoff, not a single shot', async () => {
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    let now = new Date('2031-07-15T00:00:00Z');
    const { fetch } = fakeFetch(() => 500);
    const worker = makeWorker(ctx, { fetch, now: () => now, config: { WEBHOOK_MAX_ATTEMPTS: 2 } });
    await worker.tick();
    now = new Date(now.getTime() + 3_600_000);
    await worker.tick();
    let [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'dead', attempts: 2 });
    const retry = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.deliveryRetry(s.business.id, d!.id),
      headers: s.owner.headers,
    });
    // A new budget, but the history stays: every attempt so far, the retry itself and the last failure.
    expect(retry.json()).toMatchObject({
      status: 'pending',
      attempts: 0,
      total_attempts: 2,
      manual_retries: 1,
      last_status_code: 500,
      last_error: 'HTTP 500',
    });
    now = new Date(Date.now() + 1000);
    expect(await worker.tick()).toMatchObject({ failed: 1, dead: 0 });
    [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'failed', attempts: 1, total_attempts: 3, manual_retries: 1 });
    expect(d!.next_attempt_at.getTime()).toBeGreaterThan(now.getTime());
  });

  it('times out slow endpoints and records network errors', async () => {
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    const hanging = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    await makeWorker(ctx, { fetch: hanging, config: { WEBHOOK_TIMEOUT_MS: 50 } }).tick();
    let [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'failed', attempts: 1, last_status_code: null });
    expect(d!.last_error).toBe('Нет ответа за 50 мс');

    const broken = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await makeWorker(ctx, { fetch: broken, now: () => new Date(Date.now() + 3_600_000) }).tick();
    [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'failed', attempts: 2 });
    expect(d!.last_error).toMatch(/^Ошибка сети/);
  });

  it('treats redirects as failures (no redirect following)', async () => {
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    const { fetch } = fakeFetch(() => 302);
    await makeWorker(ctx, { fetch }).tick();
    const [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'failed', last_status_code: 302 });
  });

  it('preserves per-booking order: event N+1 waits while N is failing; other bookings are not blocked', async () => {
    const s = await setupIntegration(ctx);
    const x = await makeBooking(ctx.db, s.business, s.hall.id);
    await editComment(ctx.db, s.business, x.id, 'v2');
    let now = new Date('2031-08-01T00:00:00Z');
    let failX = true;
    const { fetch, requests } = fakeFetch((r) => (failX && r.payload.data.booking.id === x.id ? 500 : 200));
    const worker = makeWorker(ctx, { fetch, now: () => now });

    await worker.tick();
    expect(requests.map((r) => r.payload.type)).toEqual(['booking.created']); // updated is held back
    const y = await makeBooking(ctx.db, s.business, s.hall.id);
    await worker.tick();
    await worker.tick();
    expect(requests.filter((r) => r.payload.data.booking.id === y.id)).toHaveLength(1);
    expect(requests.filter((r) => r.payload.data.booking.id === x.id).map((r) => r.payload.type)).toEqual([
      'booking.created',
    ]);

    failX = false;
    now = new Date(now.getTime() + 60_000);
    await runUntilIdle(worker);
    expect(requests.filter((r) => r.payload.data.booking.id === x.id).map((r) => r.payload.type)).toEqual([
      'booking.created',
      'booking.created',
      'booking.updated',
    ]);
  });

  it('a dead earlier event does not block later events of the same booking', async () => {
    const s = await setupIntegration(ctx);
    const x = await makeBooking(ctx.db, s.business, s.hall.id);
    const { fetch, requests } = fakeFetch((r) => (r.payload.type === 'booking.created' ? 500 : 200));
    const worker = makeWorker(ctx, { fetch, config: { WEBHOOK_MAX_ATTEMPTS: 1 } });
    await worker.tick();
    await editComment(ctx.db, s.business, x.id, 'later');
    await runUntilIdle(worker);
    expect(requests.map((r) => r.payload.type)).toEqual(['booking.created', 'booking.updated']);
    const ds = await deliveriesOf(s.endpoint.id);
    expect(ds.map((d) => d.status)).toEqual(['dead', 'delivered']);
  });

  it('two concurrent workers deliver every event exactly once', async () => {
    const s = await setupIntegration(ctx);
    const N = 30;
    const bookings = [];
    for (let i = 0; i < N; i += 1) bookings.push(await makeBooking(ctx.db, s.business, s.hall.id));
    for (const b of bookings.slice(0, 10)) await editComment(ctx.db, s.business, b.id, 'upd');

    const { fetch, requests } = fakeFetch(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return 200;
    });
    const w1 = makeWorker(ctx, { fetch, config: {} });
    const w2 = makeWorker(ctx, { fetch, config: {} });
    const loop = async (w: typeof w1) => {
      for (let i = 0; i < 40; i += 1) await w.tick();
    };
    await Promise.all([loop(w1), loop(w2)]);

    const ids = requests.map((r) => r.headers['x-webhook-id']);
    expect(ids).toHaveLength(N + 10);
    expect(new Set(ids).size).toBe(N + 10);
    const ds = await deliveriesOf(s.endpoint.id);
    expect(ds).toHaveLength(N + 10);
    expect(ds.every((d) => d.status === 'delivered' && d.attempts === 1)).toBe(true);
    // Per booking, created arrived before updated even with two workers racing.
    for (const b of bookings.slice(0, 10)) {
      expect(requests.filter((r) => r.payload.data.booking.id === b.id).map((r) => r.payload.type)).toEqual([
        'booking.created',
        'booking.updated',
      ]);
    }
  });

  it('start/stop runs ticks in the background', async () => {
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    const { fetch, requests } = fakeFetch();
    const worker = makeWorker(ctx, { fetch, config: { WORKER_POLL_INTERVAL_MS: 10 } });
    worker.start();
    for (let i = 0; i < 100 && requests.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    await worker.stop();
    expect(requests).toHaveLength(1);
  });
});

/** A fetch whose responses are released by the test, to hold an attempt "in flight". */
function gatedFetch() {
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const gates: ((status: number) => void)[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(input),
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      ),
    });
    const status = await new Promise<number>((resolve) => gates.push(resolve));
    return new Response('{"internal":"secret response body"}', { status });
  }) as typeof fetch;
  const waitFor = async (n: number) => {
    for (let i = 0; i < 200 && requests.length < n; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(requests).toHaveLength(n);
  };
  return { fetch: fn, requests, release: (i: number, status: number) => gates[i]!(status), waitFor };
}

describe('delivery leases (claim tokens)', () => {
  it('a manual retry while an attempt is in flight is refused with 409 IN_FLIGHT; no second concurrent send', async () => {
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    const g = gatedFetch();
    const a = makeWorker(ctx, { fetch: g.fetch });
    const tickA = a.tick();
    await g.waitFor(1);
    const [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'pending', attempts: 1 });
    expect(d!.claim_id).not.toBeNull();

    const retry = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.deliveryRetry(s.business.id, d!.id),
      headers: s.owner.headers,
    });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().error.code).toBe('IN_FLIGHT');
    // Another worker cannot claim it either, even if next_attempt_at were due.
    await ctx.db
      .updateTable('webhook_deliveries')
      .set({ next_attempt_at: new Date(0) })
      .where('id', '=', d!.id)
      .execute();
    const b = makeWorker(ctx, { fetch: g.fetch });
    expect(await b.tick()).toMatchObject({ delivered: 0, failed: 0 });
    expect(g.requests).toHaveLength(1);

    g.release(0, 200);
    expect(await tickA).toMatchObject({ delivered: 1 });
    const [after] = await deliveriesOf(s.endpoint.id);
    expect(after).toMatchObject({ status: 'delivered', attempts: 1, claim_id: null, locked_until: null });
  });

  it('a worker that outlived its lease cannot overwrite the newer outcome ("delivered" stays delivered)', async () => {
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    let now = new Date('2032-01-01T00:00:00Z');
    const g = gatedFetch();
    const a = makeWorker(ctx, { fetch: g.fetch, now: () => now });
    const tickA = a.tick(); // claims, then hangs on HTTP
    await g.waitFor(1);

    // The lease (timeout + grace) expires; worker B re-claims and delivers.
    now = new Date(now.getTime() + 10 * 60_000);
    const b = makeWorker(ctx, { fetch: g.fetch, now: () => now });
    const tickB = b.tick();
    await g.waitFor(2);
    g.release(1, 200);
    expect(await tickB).toMatchObject({ delivered: 1 });

    // A's stale attempt finally fails — its outcome must not be recorded.
    g.release(0, 503);
    expect(await tickA).toMatchObject({ lost: 1, failed: 0 });
    const [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'delivered', attempts: 2, last_status_code: 200, last_error: null });
    expect(d!.delivered_at).not.toBeNull();
    // Nothing is sent a third time.
    now = new Date(now.getTime() + 3_600_000);
    await runUntilIdle(makeWorker(ctx, { fetch: g.fetch, now: () => now }));
    expect(g.requests).toHaveLength(2);
  });

  it('a lease that expires without an outcome counts as an attempt: a poison delivery ends dead, not re-sent forever', async () => {
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    let now = new Date('2032-02-01T00:00:00Z');
    await dispatchOutbox(ctx.db, now);
    // Simulate a worker killed between claim and outcome, 20 times in a row.
    for (let i = 0; i < 20; i += 1) {
      await claimDueDeliveries(ctx.db, now, 10, 65_000, 8);
      now = new Date(now.getTime() + 70_000);
    }
    const [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'dead', attempts: 8, last_error: LOST_LEASE_ERROR, claim_id: null });
  });

  it('blocks destinations that resolve to internal addresses at send time and never stores response bodies', async () => {
    const s = await setupIntegration(ctx, { url: 'https://rebind.example.com/hook' });
    await makeBooking(ctx.db, s.business, s.hall.id);
    const { fetch, requests } = fakeFetch();
    await makeWorker(ctx, { fetch, resolveHost: async () => ['10.0.0.7'] }).tick();
    expect(requests).toHaveLength(0);
    let [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'failed', attempts: 1, last_status_code: null });
    // Human-readable (Russian) reason only — no machine prefix in the tenant-visible log.
    expect(d!.last_error).toBe('Адрес указывает во внутреннюю сеть');

    // Same endpoint, now public: an error response's body (could be an internal service's answer) is not kept.
    const g = gatedFetch();
    const w = makeWorker(ctx, { fetch: g.fetch, now: () => new Date(Date.now() + 3_600_000) });
    const t = w.tick();
    await g.waitFor(1);
    g.release(0, 400);
    await t;
    [d] = await deliveriesOf(s.endpoint.id);
    expect(d).toMatchObject({ status: 'failed', last_status_code: 400, last_error: 'HTTP 400' });
    const log = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.deliveries(s.business.id),
      headers: s.owner.headers,
    });
    expect(log.body).not.toContain('secret response body');
  });
});

describe('retention', () => {
  it('purges finished deliveries, dispatched events with nothing pending, old inbound events, OTP and sessions', async () => {
    const s = await setupIntegration(ctx);
    const old = await makeBooking(ctx.db, s.business, s.hall.id);
    const keep = await makeBooking(ctx.db, s.business, s.hall.id);
    const { fetch } = fakeFetch((r) => (r.payload.data.booking.id === keep.id ? 500 : 200));
    await runUntilIdle(makeWorker(ctx, { fetch }));
    const later = new Date(Date.now() + 40 * 86_400_000);
    await ctx.db
      .insertInto('otp_challenges')
      .values({ phone: '+79990009999', code_hash: 'x', expires_at: new Date(), created_at: new Date() })
      .execute();

    const res = await purgeOldRecords(ctx.db, later, 30);
    expect(res.deliveries).toBeGreaterThanOrEqual(1);
    expect(res.otpChallenges).toBeGreaterThanOrEqual(1);
    const left = await ctx.db
      .selectFrom('outbox_events')
      .select('aggregate_id')
      .where('aggregate_id', 'in', [old.id, keep.id])
      .execute();
    // The failing (still retried) delivery keeps its event; the delivered one is gone.
    expect(left.map((r) => r.aggregate_id)).toEqual([keep.id]);
    expect(await deliveriesOf(s.endpoint.id)).toHaveLength(1);
  });
});
