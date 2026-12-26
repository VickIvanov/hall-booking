import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths, WebhookPayload } from '@hb/shared';
import { createTestContext, createUser, type TestContext } from './helpers';
import {
  fakeFetch,
  makeBooking,
  makeWorker,
  resetWorkerState,
  runUntilIdle,
  setupIntegration,
} from './integrations-fixtures';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext({ PUBLIC_API_URL: 'https://api.example.test/' });
});
afterAll(async () => {
  await ctx?.close();
});

describe('integration endpoints admin API', () => {
  it('CRUD with secret shown on create / reveal / rotate only', async () => {
    const s = await setupIntegration(ctx);
    const url = apiPaths.endpoints(s.business.id);
    const created = await ctx.app.inject({
      method: 'POST',
      url,
      headers: s.owner.headers,
      payload: { name: 'amoCRM', url: 'https://crm.example.test/hook' },
    });
    expect(created.statusCode).toBe(201);
    const ep = created.json();
    expect(ep.secret).toMatch(/^whsec_/);
    expect(ep.secret_preview).toBe(`${ep.secret.slice(0, 10)}…`);
    expect(ep.event_types).toEqual(['booking.created', 'booking.updated', 'booking.cancelled']);
    expect(ep.inbound_url).toBe(`https://api.example.test/api/v1/integrations/inbound/${ep.id}`);

    const list = await ctx.app.inject({ method: 'GET', url, headers: s.owner.headers });
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((x: { id: string }) => x.id)).toContain(ep.id);
    expect(JSON.stringify(list.json())).not.toContain(ep.secret);

    const reveal = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.endpointSecret(s.business.id, ep.id),
      headers: s.owner.headers,
    });
    expect(reveal.json().secret).toBe(ep.secret);

    const patched = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.endpoint(s.business.id, ep.id),
      headers: s.owner.headers,
      payload: { event_types: ['booking.cancelled', 'booking.cancelled'], is_active: false, name: 'CRM 2' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      event_types: ['booking.cancelled'],
      is_active: false,
      name: 'CRM 2',
    });
    expect(patched.json().secret).toBeUndefined();

    const rotated = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.endpointRotateSecret(s.business.id, ep.id),
      headers: s.owner.headers,
    });
    expect(rotated.json().secret).not.toBe(ep.secret);

    const bad = await ctx.app.inject({
      method: 'POST',
      url,
      headers: s.owner.headers,
      payload: { name: 'x', url: 'ftp://nope' },
    });
    expect(bad.statusCode).toBe(400);
    const badTypes = await ctx.app.inject({
      method: 'POST',
      url,
      headers: s.owner.headers,
      payload: { name: 'x', url: 'https://ok.test', event_types: ['booking.exploded'] },
    });
    expect(badTypes.statusCode).toBe(400);

    const del = await ctx.app.inject({
      method: 'DELETE',
      url: apiPaths.endpoint(s.business.id, ep.id),
      headers: s.owner.headers,
    });
    expect(del.statusCode).toBe(204);
    const gone = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.endpointSecret(s.business.id, ep.id),
      headers: s.owner.headers,
    });
    expect(gone.statusCode).toBe(404);
  });

  it('SSRF guard: internal / private / loopback / metadata URLs are refused on create and update', async () => {
    const s = await setupIntegration(ctx);
    const url = apiPaths.endpoints(s.business.id);
    const internal = [
      'http://backend:3000/api/v1/businesses',
      'http://mock-crm:4000/api/config',
      'http://postgres:5432/',
      'http://127.0.0.1:3000/api/docs/json',
      'http://localhost:4000/api/reset',
      'http://[::1]:3000/',
      'http://[::ffff:127.0.0.1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/hook',
      'http://172.17.0.1/hook',
      'http://192.168.1.10/hook',
      'http://2130706433/', // 127.0.0.1 as a decimal
      'http://0x7f.1/', // 127.0.0.1, hex shorthand
      'http://[fd00::1]/',
      'http://crm.internal/hook',
      'http://printer.local/hook',
    ];
    for (const target of internal) {
      const res = await ctx.app.inject({
        method: 'POST',
        url,
        headers: s.owner.headers,
        payload: { name: 'x', url: target },
      });
      expect(res.statusCode, target).toBe(400);
      expect(res.json().error).toMatchObject({ code: 'VALIDATION_ERROR', details: [{ path: '/url' }] });
    }
    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.endpoint(s.business.id, s.endpoint.id),
      headers: s.owner.headers,
      payload: { url: 'http://169.254.169.254/' },
    });
    expect(patch.statusCode).toBe(400);
    // The demo mock CRM webhook URL is allowlisted — but only its webhook path, not the rest of the service.
    const demo = await ctx.app.inject({
      method: 'POST',
      url,
      headers: s.owner.headers,
      payload: { name: 'demo', url: ctx.config.MOCK_CRM_WEBHOOK_URL },
    });
    expect(demo.statusCode, demo.body).toBe(201);
    const sibling = new URL('/api/reset', ctx.config.MOCK_CRM_WEBHOOK_URL).toString();
    const notDemo = await ctx.app.inject({
      method: 'POST',
      url,
      headers: s.owner.headers,
      payload: { name: 'x', url: sibling },
    });
    expect(notDemo.statusCode).toBe(400);
    const ok = await ctx.app.inject({
      method: 'POST',
      url,
      headers: s.owner.headers,
      payload: { name: 'crm', url: 'https://hooks.example.com/amo?x=1' },
    });
    expect(ok.statusCode).toBe(201);
  });

  it('tenant isolation: other businesses and anonymous users get 404 / 401', async () => {
    const a = await setupIntegration(ctx);
    const b = await setupIntegration(ctx);
    const stranger = await createUser(ctx.db);
    for (const [method, url] of [
      ['GET', apiPaths.endpoints(a.business.id)],
      ['GET', apiPaths.endpointSecret(a.business.id, a.endpoint.id)],
      ['GET', apiPaths.deliveries(a.business.id)],
      ['GET', apiPaths.apiKeys(a.business.id)],
    ] as const) {
      const res = await ctx.app.inject({ method, url, headers: stranger.headers });
      expect(res.statusCode, url).toBe(404);
      const anon = await ctx.app.inject({ method, url });
      expect(anon.statusCode, url).toBe(401);
    }
    // Owner of B addressing A's endpoint through B's business path.
    for (const [method, url] of [
      ['GET', apiPaths.endpointSecret(b.business.id, a.endpoint.id)],
      ['PATCH', apiPaths.endpoint(b.business.id, a.endpoint.id)],
      ['DELETE', apiPaths.endpoint(b.business.id, a.endpoint.id)],
      ['POST', apiPaths.endpointRotateSecret(b.business.id, a.endpoint.id)],
    ] as const) {
      const res = await ctx.app.inject({
        method,
        url,
        headers: b.owner.headers,
        ...(method === 'PATCH' && { payload: { name: 'hijack' } }),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    const still = await ctx.db
      .selectFrom('integration_endpoints')
      .select('name')
      .where('id', '=', a.endpoint.id)
      .executeTakeFirstOrThrow();
    expect(still.name).toBe('CRM');
  });

  it('deliveries log: list, filters, detail with payload, foreign ids → 404', async () => {
    await resetWorkerState(ctx.db);
    const s = await setupIntegration(ctx);
    const booking = await makeBooking(ctx.db, s.business, s.hall.id);
    const { fetch } = fakeFetch();
    await runUntilIdle(makeWorker(ctx, { fetch }));

    const list = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.deliveries(s.business.id),
      headers: s.owner.headers,
    });
    expect(list.statusCode).toBe(200);
    const [item] = list.json().items;
    expect(item).toMatchObject({
      endpoint_id: s.endpoint.id,
      endpoint_name: 'CRM',
      event_type: 'booking.created',
      booking_id: booking.id,
      status: 'delivered',
      attempts: 1,
      last_status_code: 200,
      next_attempt_at: null,
    });

    const filtered = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.deliveries(s.business.id),
      query: { status: 'failed' },
      headers: s.owner.headers,
    });
    expect(filtered.json().items).toHaveLength(0);
    const page = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.deliveries(s.business.id),
      query: { before: item.created_at },
      headers: s.owner.headers,
    });
    expect(page.json().items).toHaveLength(0);

    const detail = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.delivery(s.business.id, item.id),
      headers: s.owner.headers,
    });
    expect(detail.statusCode).toBe(200);
    expect(WebhookPayload.parse(detail.json().payload).data.booking.id).toBe(booking.id);

    const other = await setupIntegration(ctx);
    for (const req of [
      { method: 'GET' as const, url: apiPaths.delivery(other.business.id, item.id) },
      { method: 'POST' as const, url: apiPaths.deliveryRetry(other.business.id, item.id) },
    ]) {
      const res = await ctx.app.inject({ ...req, headers: other.owner.headers });
      expect(res.statusCode).toBe(404);
    }
  });
});

describe('demo seed helper', () => {
  it('ensureMockCrmEndpoint is idempotent; the secret is random (never a repo value) and kept across runs', async () => {
    const { ensureMockCrmEndpoint, writeMockCrmLink } = await import('../src/modules/integrations/demo');
    const { LEAKED_DEMO_SECRET } = await import('../src/config');
    const s = await setupIntegration(ctx);
    const cfg = { ...ctx.config, MOCK_CRM_WEBHOOK_SECRET: undefined };
    const l1 = await ensureMockCrmEndpoint(ctx.db, cfg, s.business.id);
    const l2 = await ensureMockCrmEndpoint(ctx.db, cfg, s.business.id);
    expect(l1.endpointId).toBe(ctx.config.MOCK_CRM_ENDPOINT_ID);
    expect(l2).toEqual(l1);
    expect(l1.secret).toMatch(/^whsec_/);
    expect(l1.secret).not.toBe(LEAKED_DEMO_SECRET);
    const rows = await ctx.db
      .selectFrom('integration_endpoints')
      .selectAll()
      .where('id', '=', l1.endpointId)
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      business_id: s.business.id,
      url: ctx.config.MOCK_CRM_WEBHOOK_URL,
      secret: l1.secret,
    });

    // A database still carrying the once-published demo secret gets a fresh one on the next seed.
    await ctx.db
      .updateTable('integration_endpoints')
      .set({ secret: LEAKED_DEMO_SECRET })
      .where('id', '=', l1.endpointId)
      .execute();
    const l3 = await ensureMockCrmEndpoint(ctx.db, cfg, s.business.id);
    expect(l3.secret).not.toBe(LEAKED_DEMO_SECRET);
    // An operator-provided secret wins.
    const l4 = await ensureMockCrmEndpoint(
      ctx.db,
      { ...cfg, MOCK_CRM_WEBHOOK_SECRET: 'whsec_operator_value_123456' },
      s.business.id,
    );
    expect(l4.secret).toBe('whsec_operator_value_123456');

    // The link file for the mock CRM container.
    const { mkdtemp, readFile, stat } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(`${tmpdir()}/hb-link-`);
    await writeMockCrmLink(`${dir}/link.json`, l4);
    expect(JSON.parse(await readFile(`${dir}/link.json`, 'utf8'))).toEqual({
      endpoint_id: l4.endpointId,
      secret: l4.secret,
    });
    expect((await stat(`${dir}/link.json`)).mode & 0o077).toBe(0);
  });

  it('refuses to start in production with the once-published demo secret', async () => {
    const { loadConfig, LEAKED_DEMO_SECRET } = await import('../src/config');
    expect(() => loadConfig({ NODE_ENV: 'production', MOCK_CRM_WEBHOOK_SECRET: LEAKED_DEMO_SECRET })).toThrow(
      /public demo value/,
    );
    expect(loadConfig({ NODE_ENV: 'production' }).MOCK_CRM_WEBHOOK_SECRET).toBeUndefined();
  });
});
