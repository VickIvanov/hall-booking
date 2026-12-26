import { afterEach, describe, expect, it } from 'vitest';
import { signRequest } from '@hb/shared/webhook-signature';
import type { WebhookPayload } from '@hb/shared';
import { buildMockCrm, WEBHOOK_PATH, type MockCrm } from '../src/app';

const SECRET = 'whsec_mock_test_secret_000';
const ENDPOINT = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';
const BOOKING = '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d';

function payload(
  id: string,
  version = 1,
  status: 'pending' | 'confirmed' | 'cancelled' = 'confirmed',
): WebhookPayload {
  const iso = '2031-01-01T07:00:00.000Z';
  return {
    id,
    type:
      status === 'cancelled' ? 'booking.cancelled' : version === 1 ? 'booking.created' : 'booking.updated',
    occurred_at: iso,
    business_id: '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d',
    source: 'admin',
    data: {
      booking: {
        id: BOOKING,
        business_id: '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d',
        hall_id: '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
        client_user_id: null,
        client_name: 'Анна',
        client_phone: '+79990001122',
        starts_at: iso,
        ends_at: '2031-01-01T08:00:00.000Z',
        status,
        payment_status: 'unpaid',
        total_price: 100000,
        promo_code_id: null,
        source: 'admin',
        external_ref: null,
        series_id: null,
        comment: null,
        version,
        cancelled_at: status === 'cancelled' ? iso : null,
        cancel_reason: null,
        cancelled_by: status === 'cancelled' ? 'admin' : null,
        created_at: iso,
        updated_at: iso,
      },
    },
  };
}

function signed(p: WebhookPayload, opts: { secret?: string; nowSec?: number; headerId?: string } = {}) {
  const rawBody = JSON.stringify(p);
  return {
    method: 'POST' as const,
    url: WEBHOOK_PATH,
    headers: {
      ...signRequest({
        secret: opts.secret ?? SECRET,
        id: opts.headerId ?? p.id,
        event: p.type,
        rawBody,
        nowSec: opts.nowSec,
      }),
    } as Record<string, string>,
    payload: rawBody,
  };
}

let app: MockCrm | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

async function build(extra: Partial<Parameters<typeof buildMockCrm>[0]> = {}) {
  app = await buildMockCrm({
    targetApiUrl: 'http://api.test/',
    config: { secret: SECRET, endpoint_id: ENDPOINT },
    ...extra,
  });
  return app;
}

describe('mock CRM webhook receiver', () => {
  it('accepts a correctly signed webhook and dedupes by event id', async () => {
    const crm = await build();
    const id = 'a0000000-0000-4000-8000-000000000001';
    const r1 = await crm.inject(signed(payload(id)));
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toEqual({ ok: true, duplicate: false });
    const r2 = await crm.inject(signed(payload(id)));
    expect(r2.json()).toEqual({ ok: true, duplicate: true });

    const events = (await crm.inject({ method: 'GET', url: '/api/events' })).json().items;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id, type: 'booking.created', deliveries: 2, booking_id: BOOKING });
    expect(crm.state.stats).toMatchObject({ requests: 2, accepted: 1, duplicates: 1 });
  });

  it('rejects bad signature, stale timestamp, mismatching id header, invalid payload, missing secret', async () => {
    const crm = await build();
    const id = 'a0000000-0000-4000-8000-000000000002';
    expect((await crm.inject(signed(payload(id), { secret: 'whsec_wrong_wrong' }))).statusCode).toBe(401);
    expect(
      (await crm.inject(signed(payload(id), { nowSec: Math.floor(Date.now() / 1000) - 3600 }))).statusCode,
    ).toBe(401);
    const req = signed(payload(id));
    expect((await crm.inject({ ...req, payload: req.payload.replace('Анна', 'Борис') })).statusCode).toBe(
      401,
    );
    expect((await crm.inject(signed(payload(id), { headerId: 'other' }))).statusCode).toBe(400);
    const junk = '{"hello":"world"}';
    const junkReq = {
      method: 'POST' as const,
      url: WEBHOOK_PATH,
      headers: { ...signRequest({ secret: SECRET, id: 'x', event: 'x', rawBody: junk }) } as Record<
        string,
        string
      >,
      payload: junk,
    };
    expect((await crm.inject(junkReq)).statusCode).toBe(400);
    expect(crm.state.events.size).toBe(0);
    expect(crm.state.stats.rejected_signature).toBe(3);

    await crm.inject({ method: 'POST', url: '/api/config', payload: { secret: null } });
    expect((await crm.inject(signed(payload(id)))).statusCode).toBe(401);
  });

  it('failure injection: next N requests fail with the configured status, then recover', async () => {
    const crm = await build();
    const cfg = await crm.inject({
      method: 'POST',
      url: '/api/config',
      payload: { fail_next: 2, fail_status: 502 },
    });
    expect(cfg.json()).toMatchObject({ fail_next: 2, fail_status: 502, secret_configured: true });
    expect(JSON.stringify(cfg.json())).not.toContain(SECRET);
    const id = 'a0000000-0000-4000-8000-000000000003';
    expect((await crm.inject(signed(payload(id)))).statusCode).toBe(502);
    expect((await crm.inject(signed(payload(id)))).statusCode).toBe(502);
    expect((await crm.inject(signed(payload(id)))).statusCode).toBe(200);
    expect(crm.state.stats).toMatchObject({ injected_failures: 2, accepted: 1 });
    expect(
      (await crm.inject({ method: 'POST', url: '/api/config', payload: { fail_next: -1 } })).statusCode,
    ).toBe(400);
  });

  it('slow mode delays responses', async () => {
    const crm = await build();
    await crm.inject({ method: 'POST', url: '/api/config', payload: { delay_ms: 120 } });
    const started = Date.now();
    await crm.inject(signed(payload('a0000000-0000-4000-8000-000000000004')));
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });

  it('keeps the newest booking snapshot even if events arrive out of order', async () => {
    const crm = await build();
    await crm.inject(signed(payload('a0000000-0000-4000-8000-000000000005', 3, 'cancelled')));
    await crm.inject(signed(payload('a0000000-0000-4000-8000-000000000006', 2)));
    expect(crm.state.bookings.get(BOOKING)).toMatchObject({ version: 3, status: 'cancelled' });
  });

  it('reset clears data but keeps secret and endpoint id', async () => {
    const crm = await build();
    await crm.inject({ method: 'POST', url: '/api/config', payload: { fail_next: 5 } });
    await crm.inject(signed(payload('a0000000-0000-4000-8000-000000000007')));
    await crm.inject({ method: 'POST', url: '/api/reset' });
    const state = (await crm.inject({ method: 'GET', url: '/api/state' })).json();
    expect(state.events).toHaveLength(0);
    expect(state.config).toMatchObject({ fail_next: 0, secret_configured: true, endpoint_id: ENDPOINT });
  });
});

describe('mock CRM inbound sender', () => {
  it('signs inbound events for our API and can repeat the same event', async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: String(init?.body),
      });
      return new Response(JSON.stringify({ result: 'applied' }), { status: 200 });
    }) as typeof fetch;
    const crm = await build({ fetch: fakeFetch });
    const res = await crm.inject({
      method: 'POST',
      url: '/api/send-inbound',
      payload: { type: 'booking.cancelled', booking_id: BOOKING, reason: 'Отмена', repeat: 2 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().url).toBe(`http://api.test/api/v1/integrations/inbound/${ENDPOINT}`);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toBe(calls[1]!.body);
    const body = JSON.parse(calls[0]!.body);
    expect(body).toMatchObject({ type: 'booking.cancelled', booking_id: BOOKING, reason: 'Отмена' });
    expect(body.event_id).toMatch(/^crm-/);
    const { verifySignature } = await import('@hb/shared/webhook-signature');
    expect(
      verifySignature({
        secret: SECRET,
        rawBody: calls[0]!.body,
        timestamp: calls[0]!.headers['X-Webhook-Timestamp'],
        signature: calls[0]!.headers['X-Webhook-Signature'],
      }),
    ).toEqual({ ok: true });
    expect(crm.state.inbound).toHaveLength(2);
  });

  it('requires configuration and validates the body; network errors are reported', async () => {
    const failing = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    const crm = await build({ fetch: failing, config: {} });
    const notConfigured = await crm.inject({
      method: 'POST',
      url: '/api/send-inbound',
      payload: { type: 'booking.cancelled', booking_id: BOOKING },
    });
    expect(notConfigured.statusCode).toBe(409);
    await crm.inject({
      method: 'POST',
      url: '/api/config',
      payload: { secret: SECRET, endpoint_id: ENDPOINT },
    });
    const invalid = await crm.inject({
      method: 'POST',
      url: '/api/send-inbound',
      payload: { type: 'booking.cancelled' },
    });
    expect(invalid.statusCode).toBe(400);
    const down = await crm.inject({
      method: 'POST',
      url: '/api/send-inbound',
      payload: { type: 'booking.cancelled', booking_id: BOOKING },
    });
    expect(down.json().responses[0]).toMatchObject({ status: 0, body: { error: 'ECONNREFUSED' } });
  });
});

describe('mock CRM UI', () => {
  it('serves the HTML page', async () => {
    const crm = await build();
    const res = await crm.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.body).toContain('Mock CRM');
    expect(res.body).toContain('/api/send-inbound');
  });

  it('shows a loading indicator until the first state arrives (no empty tables on a slow start)', async () => {
    const crm = await build();
    const html = (await crm.inject({ method: 'GET', url: '/' })).body;
    expect(html).toContain('<main aria-busy="true">');
    expect(html).toMatch(/<div id="loading" role="status">.*Загружаем состояние мок CRM/);
    expect(
      html.match(/<tbody id="\w+"><tr><td colspan="\d" class="muted">Загрузка…<\/td><\/tr><\/tbody>/g),
    ).toHaveLength(4);
    // hidden once loaded (the script adds body.loaded after the first successful /api/state)
    expect(html).toContain('body.loaded #loading { display:none; }');
    expect(html).toContain("document.body.classList.add('loaded')");
    // the inline script is valid JavaScript
    const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
    expect(() => new Function(script)).not.toThrow();
  });
});

describe('mock CRM access control and configuration source', () => {
  it('with an admin password, the UI and /api/* need Basic auth; the signed webhook receiver stays open', async () => {
    const crm = await build({ adminPassword: 's3cret-pass' });
    const basic = (pw: string) => ({
      authorization: `Basic ${Buffer.from(`admin:${pw}`).toString('base64')}`,
    });
    for (const req of [
      { method: 'GET' as const, url: '/' },
      { method: 'GET' as const, url: '/api/state' },
      { method: 'POST' as const, url: '/api/reset' },
      { method: 'POST' as const, url: '/api/config', payload: { secret: 'whsec_attacker_123' } },
      {
        method: 'POST' as const,
        url: '/api/send-inbound',
        payload: { type: 'booking.cancelled', booking_id: BOOKING },
      },
    ]) {
      const anon = await crm.inject(req);
      expect(anon.statusCode, req.url).toBe(401);
      expect(anon.headers['www-authenticate']).toMatch(/^Basic/);
      expect((await crm.inject({ ...req, headers: basic('wrong') })).statusCode).toBe(401);
    }
    expect(crm.state.config.secret).toBe(SECRET);
    expect(
      (await crm.inject({ method: 'GET', url: '/api/state', headers: basic('s3cret-pass') })).statusCode,
    ).toBe(200);
    const hook = await crm.inject(signed(payload('a0000000-0000-4000-8000-0000000000aa')));
    expect(hook.statusCode).toBe(200);
    expect((await crm.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('picks up the seeded secret / endpoint id from the link source (start and on change)', async () => {
    let link: { secret?: string; endpoint_id?: string } | null = null;
    const crm = await build({ config: { secret: null, endpoint_id: null }, linkSource: async () => link });
    expect((await crm.inject(signed(payload('a0000000-0000-4000-8000-0000000000b1')))).statusCode).toBe(401);
    link = { secret: SECRET, endpoint_id: ENDPOINT };
    expect((await crm.inject(signed(payload('a0000000-0000-4000-8000-0000000000b2')))).statusCode).toBe(200);
    expect(crm.state.config.endpoint_id).toBe(ENDPOINT);
  });
});

describe('mock CRM serves several hall-booking endpoints (seeded demo + a newly registered business)', () => {
  const NEW_SECRET = 'whsec_new_business_secret_1';
  const NEW_ENDPOINT = 'e31c44cb-0000-4000-8000-000000000001';
  const seed = { secret: SECRET, endpoint_id: ENDPOINT };

  it('a link saved via POST /api/config survives later requests: the seed file never overwrites it', async () => {
    const crm = await build({ config: { secret: null, endpoint_id: null }, linkSource: async () => seed });
    const saved = await crm.inject({
      method: 'POST',
      url: '/api/config',
      payload: { secret: NEW_SECRET, endpoint_id: NEW_ENDPOINT },
    });
    expect(saved.json()).toMatchObject({ endpoint_id: NEW_ENDPOINT, secret_preview: 'whsec_new_…' });
    // The very next requests (the seed source is polled on each) must keep the saved link active.
    const cfg = (await crm.inject({ method: 'GET', url: '/api/config' })).json();
    expect(cfg).toMatchObject({ endpoint_id: NEW_ENDPOINT, secret_preview: 'whsec_new_…' });
    expect(cfg.links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ endpoint_id: ENDPOINT, active: false }),
        expect.objectContaining({ endpoint_id: NEW_ENDPOINT, active: true }),
      ]),
    );
    // Webhooks of BOTH businesses verify: the new one with its secret, the demo one with the seeded secret.
    const fromNew = await crm.inject(
      signed(payload('a0000000-0000-4000-8000-0000000000c1'), { secret: NEW_SECRET }),
    );
    expect(fromNew.statusCode).toBe(200);
    const fromDemo = await crm.inject(signed(payload('a0000000-0000-4000-8000-0000000000c2')));
    expect(fromDemo.statusCode).toBe(200);
    const forged = await crm.inject(
      signed(payload('a0000000-0000-4000-8000-0000000000c3'), { secret: 'whsec_somebody_else_9' }),
    );
    expect(forged.statusCode).toBe(401);
    expect(crm.state.stats).toMatchObject({ accepted: 2, rejected_signature: 1 });
    expect(crm.state.events.get('a0000000-0000-4000-8000-0000000000c1')!.endpoint_id).toBe(NEW_ENDPOINT);
  });

  it('a changed seed (re-seed / rotated demo secret) is added but does not take over a user-chosen link', async () => {
    let link = seed;
    const crm = await build({ config: { secret: null, endpoint_id: null }, linkSource: async () => link });
    expect(crm.state.config.endpoint_id).toBe(ENDPOINT); // applied at startup
    await crm.inject({
      method: 'POST',
      url: '/api/config',
      payload: { secret: NEW_SECRET, endpoint_id: NEW_ENDPOINT },
    });
    link = { secret: 'whsec_rotated_demo_secret', endpoint_id: ENDPOINT };
    await crm.inject({ method: 'GET', url: '/api/config' });
    expect(crm.state.config).toMatchObject({ endpoint_id: NEW_ENDPOINT, secret: NEW_SECRET });
    expect(crm.state.links.get(ENDPOINT)).toBe('whsec_rotated_demo_secret');
    // Switching back to a known link by id alone takes its stored secret.
    await crm.inject({ method: 'POST', url: '/api/config', payload: { endpoint_id: ENDPOINT } });
    expect(crm.state.config).toMatchObject({ endpoint_id: ENDPOINT, secret: 'whsec_rotated_demo_secret' });
  });

  it('inbound events go through the link that delivered the booking (or an explicit endpoint_id)', async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: String(init?.body),
      });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const crm = await build({
      fetch: fakeFetch,
      config: { secret: null, endpoint_id: null },
      linkSource: async () => seed,
    });
    await crm.inject({
      method: 'POST',
      url: '/api/config',
      payload: { secret: NEW_SECRET, endpoint_id: NEW_ENDPOINT },
    });
    // The booking arrived from the demo endpoint although another link is active.
    expect((await crm.inject(signed(payload('a0000000-0000-4000-8000-0000000000d1')))).statusCode).toBe(200);
    const { verifySignature } = await import('@hb/shared/webhook-signature');
    const sent = await crm.inject({
      method: 'POST',
      url: '/api/send-inbound',
      payload: { type: 'booking.cancelled', booking_id: BOOKING },
    });
    expect(sent.json()).toMatchObject({ endpoint_id: ENDPOINT });
    expect(calls[0]!.url).toBe(`http://api.test/api/v1/integrations/inbound/${ENDPOINT}`);
    const check = (secret: string, c: (typeof calls)[number]) =>
      verifySignature({
        secret,
        rawBody: c.body,
        timestamp: c.headers['X-Webhook-Timestamp'],
        signature: c.headers['X-Webhook-Signature'],
      });
    expect(check(SECRET, calls[0]!)).toEqual({ ok: true });
    const explicit = await crm.inject({
      method: 'POST',
      url: '/api/send-inbound',
      payload: { type: 'booking.cancelled', booking_id: BOOKING, endpoint_id: NEW_ENDPOINT },
    });
    expect(explicit.json()).toMatchObject({ endpoint_id: NEW_ENDPOINT });
    expect(check(NEW_SECRET, calls[1]!)).toEqual({ ok: true });
    const unknown = await crm.inject({
      method: 'POST',
      url: '/api/send-inbound',
      payload: {
        type: 'booking.cancelled',
        booking_id: BOOKING,
        endpoint_id: '00000000-0000-4000-8000-000000000999',
      },
    });
    expect(unknown.statusCode).toBe(409);
    expect(unknown.json().error.code).toBe('UNKNOWN_LINK');
  });
});
