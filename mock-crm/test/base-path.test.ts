import { afterEach, describe, expect, it } from 'vitest';
import { signRequest } from '@hb/shared/webhook-signature';
import { buildMockCrm, normalizeBasePath, WEBHOOK_PATH, type MockCrm } from '../src/app';
import { renderUi } from '../src/ui';

const SECRET = 'whsec_mock_test_secret_000';
const ENDPOINT = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';

let app: MockCrm | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

async function build(extra: Partial<Parameters<typeof buildMockCrm>[0]> = {}) {
  app = await buildMockCrm({
    targetApiUrl: 'http://api.test/',
    config: { secret: SECRET, endpoint_id: ENDPOINT },
    basePath: '/crm',
    ...extra,
  });
  return app;
}

/** A signed webhook whose payload fails schema validation: proves the request reached the receiver (400, not 404). */
function signedJunk(url: string) {
  const rawBody = JSON.stringify({ id: 'x' });
  return {
    method: 'POST' as const,
    url,
    headers: { ...signRequest({ secret: SECRET, id: 'x', event: 'booking.created', rawBody }) } as Record<
      string,
      string
    >,
    payload: rawBody,
  };
}

describe('normalizeBasePath', () => {
  it('normalizes to "" or a leading-slash path without trailing slash', () => {
    expect(normalizeBasePath(undefined)).toBe('');
    expect(normalizeBasePath('')).toBe('');
    expect(normalizeBasePath('/')).toBe('');
    expect(normalizeBasePath('crm')).toBe('/crm');
    expect(normalizeBasePath('/crm/')).toBe('/crm');
    expect(normalizeBasePath('/a/b-c')).toBe('/a/b-c');
  });

  it('refuses anything that is not a plain path', () => {
    for (const bad of ['/crm?x=1', '/c rm', '//evil.example', '/crm/../api', '/"<script>']) {
      expect(() => normalizeBasePath(bad), bad).toThrow();
    }
  });
});

describe('mock CRM under a base path', () => {
  it('serves every route under the prefix and nothing at the root', async () => {
    const crm = await build();
    expect((await crm.inject({ method: 'GET', url: '/crm/health' })).json()).toMatchObject({ ok: true });
    const state = await crm.inject({ method: 'GET', url: '/crm/api/state' });
    expect(state.statusCode).toBe(200);
    expect(state.json().config).toMatchObject({ endpoint_id: ENDPOINT });
    expect((await crm.inject({ method: 'GET', url: '/crm/api/events' })).statusCode).toBe(200);
    expect((await crm.inject({ method: 'POST', url: '/crm/api/reset', payload: {} })).statusCode).toBe(200);

    for (const url of ['/health', '/api/state', '/']) {
      expect((await crm.inject({ method: 'GET', url })).statusCode, url).toBe(404);
    }
    expect((await crm.inject(signedJunk(WEBHOOK_PATH))).statusCode).toBe(404);
  });

  it('receives webhooks at <base>/webhooks/hall-booking', async () => {
    const crm = await build();
    const res = await crm.inject(signedJunk(`/crm${WEBHOOK_PATH}`));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid payload' });
    expect(crm.state.stats.requests).toBe(1);
  });

  it('serves the UI at <base>/ and redirects <base> to it with a relative Location', async () => {
    const crm = await build();
    const page = await crm.inject({ method: 'GET', url: '/crm/' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('const BASE = "/crm";');
    expect(page.body).toContain('fetch(BASE + path');

    const redirect = await crm.inject({ method: 'GET', url: '/crm' });
    expect(redirect.statusCode).toBe(301);
    expect(redirect.headers.location).toBe('/crm/');
  });

  it('UI API calls (relative to BASE) all resolve to routes under the prefix', async () => {
    const crm = await build();
    const html = renderUi({ basePath: '/crm' });
    const paths = [...html.matchAll(/api\('([^']+)'/g)].map((m) => m[1]!);
    expect(new Set(paths)).toEqual(new Set(['/api/config', '/api/reset', '/api/send-inbound', '/api/state']));
    for (const p of paths) {
      const method = p === '/api/state' ? 'GET' : 'POST';
      const res = await crm.inject({ method, url: `/crm${p}`, payload: method === 'POST' ? {} : undefined });
      expect(res.statusCode, p).not.toBe(404);
    }
  });

  it('admin password guards the prefixed UI/API but not the prefixed webhook receiver or health', async () => {
    const crm = await build({ adminPassword: 's3cret-pass' });
    expect((await crm.inject({ method: 'GET', url: '/crm/' })).statusCode).toBe(401);
    expect((await crm.inject({ method: 'GET', url: '/crm/api/state' })).statusCode).toBe(401);
    const authed = await crm.inject({
      method: 'GET',
      url: '/crm/api/state',
      headers: { authorization: `Basic ${Buffer.from('admin:s3cret-pass').toString('base64')}` },
    });
    expect(authed.statusCode).toBe(200);
    expect((await crm.inject({ method: 'GET', url: '/crm/health' })).statusCode).toBe(200);
    expect((await crm.inject(signedJunk(`/crm${WEBHOOK_PATH}`))).statusCode).toBe(400);
  });

  it('without a base path the UI calls the root API (default behaviour unchanged)', async () => {
    const crm = await build({ basePath: undefined });
    const page = await crm.inject({ method: 'GET', url: '/' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('const BASE = "";');
    expect((await crm.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('escapes the base path inside the inline script', () => {
    expect(renderUi({ basePath: '</script>' })).toContain('const BASE = "\\u003c/script>";');
  });
});
