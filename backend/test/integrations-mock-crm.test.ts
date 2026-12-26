/**
 * End-to-end integration loop with the real mock CRM app (in-process, no sockets):
 * worker → signed webhook → mock CRM (verify, dedupe, failure injection) → signed inbound event → our API.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { buildMockCrm, WEBHOOK_PATH, type MockCrm } from '../../mock-crm/src/app';
import { webhookUrlPolicy } from '../src/config';
import { webhookUrlProblem } from '../src/lib/url-guard';
import { createTestContext, type TestContext } from './helpers';
import {
  injectFetch,
  makeBooking,
  makeWorker,
  resetWorkerState,
  runUntilIdle,
  SECRET,
  setupIntegration,
} from './integrations-fixtures';

let ctx: TestContext;
let crm: MockCrm;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await crm?.close();
  await ctx?.close();
});
beforeEach(async () => {
  await resetWorkerState(ctx.db);
});

async function setup(now?: () => Date) {
  const s = await setupIntegration(ctx, { url: `http://mock-crm.test${WEBHOOK_PATH}` });
  await crm?.close();
  crm = await buildMockCrm({
    targetApiUrl: 'http://api.test',
    config: { secret: SECRET, endpoint_id: s.endpoint.id },
    fetch: injectFetch(ctx.app),
    now,
  });
  const worker = makeWorker(ctx, { fetch: injectFetch(crm), now });
  return { ...s, worker };
}

describe('hall-booking ⇄ mock CRM', () => {
  it('delivers signed webhooks the mock verifies; a duplicate delivery is deduped by the mock', async () => {
    const s = await setup();
    const booking = await makeBooking(ctx.db, s.business, s.hall.id);
    await runUntilIdle(s.worker);
    expect(crm.state.stats).toMatchObject({ requests: 1, accepted: 1, duplicates: 0, rejected_signature: 0 });
    const [ev] = crm.state.listEvents();
    expect(ev).toMatchObject({ type: 'booking.created', booking_id: booking.id, deliveries: 1 });

    // Force the same event to be delivered again (e.g. ack lost) via the manual retry path.
    const d = await ctx.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('endpoint_id', '=', s.endpoint.id)
      .executeTakeFirstOrThrow();
    await ctx.db
      .updateTable('webhook_deliveries')
      .set({ status: 'pending', next_attempt_at: new Date() })
      .where('id', '=', d.id)
      .execute();
    await runUntilIdle(s.worker);
    expect(crm.state.stats).toMatchObject({ requests: 2, accepted: 1, duplicates: 1 });
    expect(crm.state.listEvents()).toHaveLength(1);
    expect(crm.state.listEvents()[0]!.deliveries).toBe(2);
  });

  it('mock failure injection → our retries → delivered once', async () => {
    // Worker and CRM share a pinned clock (the CRM checks the signature timestamp against its own clock).
    let now = new Date();
    const s = await setup(() => now);
    await crm.inject({ method: 'POST', url: '/api/config', payload: { fail_next: 2, fail_status: 503 } });
    await makeBooking(ctx.db, s.business, s.hall.id);
    for (let i = 0; i < 3; i += 1) {
      await s.worker.tick();
      now = new Date(now.getTime() + 3_600_000);
    }
    const d = await ctx.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('endpoint_id', '=', s.endpoint.id)
      .executeTakeFirstOrThrow();
    expect(d).toMatchObject({ status: 'delivered', attempts: 3 });
    expect(crm.state.stats).toMatchObject({ injected_failures: 2, accepted: 1 });
  });

  it('mock rejects webhooks signed with another secret', async () => {
    const s = await setup();
    await crm.inject({ method: 'POST', url: '/api/config', payload: { secret: 'whsec_some_other_secret' } });
    await makeBooking(ctx.db, s.business, s.hall.id);
    await s.worker.tick();
    expect(crm.state.stats.rejected_signature).toBe(1);
    const d = await ctx.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('endpoint_id', '=', s.endpoint.id)
      .executeTakeFirstOrThrow();
    expect(d).toMatchObject({ status: 'failed', last_status_code: 401 });
  });

  it('CRM cancels a booking (sent twice) → one effect, echo comes back with source=external', async () => {
    const s = await setup();
    const booking = await makeBooking(ctx.db, s.business, s.hall.id);
    await runUntilIdle(s.worker);

    const res = await crm.inject({
      method: 'POST',
      url: '/api/send-inbound',
      payload: { type: 'booking.cancelled', booking_id: booking.id, reason: 'Отменено в CRM', repeat: 2 },
    });
    expect(res.statusCode).toBe(200);
    const { responses, url } = res.json();
    expect(url).toBe(`http://api.test${apiPaths.inbound(s.endpoint.id)}`);
    expect(responses.map((r: { status: number }) => r.status)).toEqual([200, 200]);
    expect(responses[0].body).toMatchObject({ result: 'applied', status: 'cancelled' });
    expect(responses[1].body).toEqual(responses[0].body);
    // the repeat is recognised as a duplicate on both sides (replayed answer; marked in the mock's log)
    expect(responses.map((r: { replayed: boolean }) => r.replayed)).toEqual([false, true]);
    expect(crm.state.inbound.map((i) => i.replayed).sort()).toEqual([false, true]);

    const row = await ctx.db
      .selectFrom('bookings')
      .selectAll()
      .where('id', '=', booking.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'cancelled', cancelled_by: 'external', version: 2 });

    await runUntilIdle(s.worker);
    const events = crm.state.listEvents().filter((e) => e.booking_id === booking.id);
    expect(events.map((e) => [e.type, e.source]).sort()).toEqual([
      ['booking.cancelled', 'external'],
      ['booking.created', 'admin'],
    ]);
    expect(crm.state.bookings.get(booking.id)).toMatchObject({ status: 'cancelled', version: 2 });
    expect(crm.state.inbound).toHaveLength(2);
  });

  it('CRM confirms and marks as paid', async () => {
    const s = await setup();
    const booking = await makeBooking(ctx.db, s.business, s.hall.id, { status: 'pending' });
    const res = await crm.inject({
      method: 'POST',
      url: '/api/send-inbound',
      payload: {
        type: 'booking.status_changed',
        booking_id: booking.id,
        status: 'confirmed',
        payment_status: 'paid',
      },
    });
    expect(res.json().responses[0]).toMatchObject({
      status: 200,
      body: { result: 'applied', status: 'confirmed', payment_status: 'paid' },
    });
  });

  it('deployed demo (/crm): a NEW endpoint at the mock URL is accepted, registered next to the seeded one, both verify', async () => {
    const origin = 'https://hb-demo.example.com';
    const mockUrl = `${origin}/crm${WEBHOOK_PATH}`;
    // The admin UI's deployment preset passes the SSRF guard of a production deployment (start.sh sets
    // MOCK_CRM_WEBHOOK_URL to exactly this URL; it is https anyway).
    const policy = webhookUrlPolicy({
      NODE_ENV: 'production',
      MOCK_CRM_WEBHOOK_URL: mockUrl,
      WEBHOOK_ALLOWED_URL_PREFIXES: undefined,
    });
    expect(webhookUrlProblem(mockUrl, policy)).toBeNull();

    const demo = await setupIntegration(ctx, { url: mockUrl, secret: 'whsec_seeded_demo_secret_0123456789' });
    const mine = await setupIntegration(ctx, {
      url: mockUrl,
      secret: 'whsec_new_endpoint_secret_9876543210',
    });
    await crm?.close();
    // The seed hands only the demo link to the mock (link file); the new endpoint is registered via the mock's API —
    // what the «Зарегистрировать в мок CRM» button / the settings form of the mock page do.
    crm = await buildMockCrm({
      targetApiUrl: 'http://api.test',
      basePath: '/crm',
      linkSource: async () => ({ secret: demo.endpoint.secret, endpoint_id: demo.endpoint.id }),
      fetch: injectFetch(ctx.app),
    });
    const reg = await crm.inject({
      method: 'POST',
      url: '/crm/api/config',
      payload: { secret: mine.endpoint.secret, endpoint_id: mine.endpoint.id },
    });
    expect(reg.statusCode).toBe(200);

    const worker = makeWorker(ctx, { fetch: injectFetch(crm) });
    const a = await makeBooking(ctx.db, demo.business, demo.hall.id);
    const b = await makeBooking(ctx.db, mine.business, mine.hall.id);
    await runUntilIdle(worker);
    const deliveries = await ctx.db
      .selectFrom('webhook_deliveries')
      .select(['endpoint_id', 'status'])
      .where('endpoint_id', 'in', [demo.endpoint.id, mine.endpoint.id])
      .execute();
    expect(deliveries.map((d) => d.status)).toEqual(['delivered', 'delivered']);
    expect(crm.state.stats).toMatchObject({ accepted: 2, rejected_signature: 0 });
    expect(crm.state.bookings.get(a.id)?.endpoint_id).toBe(demo.endpoint.id);
    expect(crm.state.bookings.get(b.id)?.endpoint_id).toBe(mine.endpoint.id);

    // The CRM answers each booking through the link it came from.
    const res = await crm.inject({
      method: 'POST',
      url: '/crm/api/send-inbound',
      payload: { type: 'booking.status_changed', booking_id: b.id, payment_status: 'paid' },
    });
    expect(res.json()).toMatchObject({ endpoint_id: mine.endpoint.id, responses: [{ status: 200 }] });
  });
});
