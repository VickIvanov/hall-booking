/**
 * The same hard properties over real HTTP against the running stack (docker compose: nginx → backend → Postgres).
 * Base URL: HB_LIVE_URL (default http://localhost:8080). Run with `npm run test:live -w @hb/backend`; it is excluded
 * from the default `vitest run` and FAILS (never silently skips) when the stack is not reachable.
 * Uses fresh businesses per run, so it can run next to other test agents and the demo data. The two admin accounts
 * are stable (created on the first run, reused afterwards): reruns must not spend the per-address sign-up budget
 * (SIGNUPS_PER_IP_PER_HOUR) of the demo stack, where every host request arrives from one address.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { signRequest } from '@hb/shared/webhook-signature';

const BASE = process.env.HB_LIVE_URL ?? 'http://localhost:8080';

async function reachable(): Promise<boolean> {
  try {
    const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}
const live = await reachable();
if (!live) throw new Error(`live stack is not reachable at ${BASE} (start it: docker compose up -d --wait)`);

interface Http {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  headers: Headers;
}
async function http(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Http> {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(opts.token && { authorization: `Bearer ${opts.token}` }),
      // one Content-Type only (signed header sets carry their own; fetch would join duplicates with ", ")
      ...(opts.body !== undefined &&
        !Object.keys(opts.headers ?? {}).some((k) => k.toLowerCase() === 'content-type') && {
          'content-type': 'application/json',
        }),
      ...opts.headers,
    },
    body:
      opts.body === undefined
        ? undefined
        : typeof opts.body === 'string'
          ? opts.body
          : JSON.stringify(opts.body),
  });
  const text = await r.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* keep text */
  }
  return { status: r.status, body, headers: r.headers };
}

const runId = `${Date.now().toString(36)}${process.pid.toString(36)}`;
async function login(p: string): Promise<string> {
  expect((await http('POST', apiPaths.otpRequest, { body: { phone: p } })).status).toBe(200);
  const v = await http('POST', apiPaths.otpVerify, { body: { phone: p, code: '0000', name: 'Live test' } });
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  return v.body.token;
}

/** A future date far from the demo bookings: 2 years ahead, a Tuesday-ish day picked per run. */
const day = (() => {
  const d = new Date(Date.now() + 730 * 86400000);
  return d.toISOString().slice(0, 10);
})();
const at = (hm: string) => new Date(`${day}T${hm}:00+03:00`).toISOString();

async function business(token: string, tag: string) {
  const b = await http('POST', apiPaths.businesses, {
    token,
    body: { name: `Live ${tag}`, slug: `live-${tag}-${runId}`.toLowerCase() },
  });
  expect(b.status, JSON.stringify(b.body)).toBe(201);
  const h = await http('POST', apiPaths.halls(b.body.id), {
    token,
    body: {
      name: 'Зал',
      base_price_per_hour: 150000,
      working_hours: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        weekday,
        opens_at: '08:00',
        closes_at: '23:00',
      })),
    },
  });
  expect(h.status, JSON.stringify(h.body)).toBe(201);
  return { id: b.body.id as string, slug: b.body.slug as string, hallId: h.body.id as string };
}

describe(`live stack at ${BASE}`, () => {
  let tokenA: string;
  let tokenB: string;
  let A: Awaited<ReturnType<typeof business>>;
  let B: Awaited<ReturnType<typeof business>>;

  beforeAll(async () => {
    tokenA = await login('+79960000001');
    tokenB = await login('+79960000002');
    A = await business(tokenA, 'a');
    B = await business(tokenB, 'b');
  });

  it('40 parallel overlapping creates over HTTP: only 201/409 SLOT_TAKEN, no overlaps in the calendar', async () => {
    const starts = Array.from({ length: 40 }, (_, i) => 8 * 60 + (i % 20) * 30);
    const hm = (m: number) =>
      `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const results = await Promise.all(
      starts.map((s) =>
        http('POST', apiPaths.bookings(A.id), {
          token: tokenA,
          body: {
            hall_id: A.hallId,
            starts_at: at(hm(s)),
            ends_at: at(hm(s + 90)),
            client_name: 'Live',
            client_phone: '+79990001122',
          },
        }),
      ),
    );
    // Parallel by design: which of the overlapping requests wins is up to the race, but every loser is a clean
    // 409 SLOT_TAKEN, the first request of the earliest start always fits, and identical pairs never both win.
    for (const r of results) {
      if (r.status !== 201) {
        expect(r.status, JSON.stringify(r.body)).toBe(409);
        expect(r.body.error.code).toBe('SLOT_TAKEN');
      }
    }
    const created = results.filter((r) => r.status === 201).length;
    expect(created).toBeGreaterThanOrEqual(1);
    expect(created).toBeLessThanOrEqual(7); // starts 08:00…17:30 every 30 min fit at most 7 disjoint 90-min sessions
    for (let i = 0; i < 20; i += 1) {
      expect(results[i]!.status === 201 && results[i + 20]!.status === 201, `start #${i} booked twice`).toBe(
        false,
      );
    }
    const list = await http(
      'GET',
      `${apiPaths.bookings(A.id)}?from=${encodeURIComponent(at('00:00'))}&to=${encodeURIComponent(at('23:59'))}`,
      { token: tokenA },
    );
    expect(list.status).toBe(200);
    const items = list.body.items as { starts_at: string; ends_at: string }[];
    expect(items.length).toBe(results.filter((r) => r.status === 201).length);
    for (let i = 0; i < items.length; i += 1)
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i]!;
        const b = items[j]!;
        expect(
          a.starts_at < b.ends_at && b.starts_at < a.ends_at,
          `${a.starts_at} overlaps ${b.starts_at}`,
        ).toBe(false);
      }
  });

  it('cancel frees the slot immediately; public availability shows it free and leaks no client data', async () => {
    const c = await http('POST', apiPaths.bookings(B.id), {
      token: tokenB,
      body: {
        hall_id: B.hallId,
        starts_at: at('20:00'),
        ends_at: at('22:00'),
        client_name: 'Тайный клиент',
        client_phone: '+79990009988',
      },
    });
    expect(c.status).toBe(201);
    const pub = await http('GET', `${apiPaths.publicAvailability(B.slug)}?date=${day}`);
    expect(pub.status).toBe(200);
    expect(JSON.stringify(pub.body)).not.toContain('Тайный');
    expect(JSON.stringify(pub.body)).not.toContain('+79990009988');
    expect(pub.body.halls[0].busy).toHaveLength(1);
    const x = await http('POST', apiPaths.bookingCancel(B.id, c.body.id), { token: tokenB, body: {} });
    expect(x.status).toBe(200);
    const again = await http('POST', apiPaths.bookings(B.id), {
      token: tokenB,
      body: {
        hall_id: B.hallId,
        starts_at: at('20:00'),
        ends_at: at('21:00'),
        client_name: 'Next',
        client_phone: '+79990009977',
      },
    });
    expect(again.status).toBe(201);
  });

  it('tenant isolation over HTTP: A cannot see or touch B', async () => {
    const bBooking = (
      await http(
        'GET',
        `${apiPaths.bookings(B.id)}?from=${encodeURIComponent(at('00:00'))}&to=${encodeURIComponent(at('23:59'))}`,
        { token: tokenB },
      )
    ).body.items[0];
    expect(bBooking).toBeTruthy();
    const probes: [string, string, unknown?][] = [
      ['GET', apiPaths.business(B.id)],
      ['GET', apiPaths.halls(B.id)],
      ['GET', apiPaths.booking(B.id, bBooking.id)],
      ['GET', apiPaths.booking(A.id, bBooking.id)],
      ['POST', apiPaths.bookingCancel(B.id, bBooking.id), {}],
      ['POST', apiPaths.bookingCancel(A.id, bBooking.id), {}],
      ['PATCH', apiPaths.hall(A.id, B.hallId), { name: 'pwned' }],
      ['GET', apiPaths.endpoints(B.id)],
      [
        'POST',
        apiPaths.bookings(A.id),
        {
          hall_id: B.hallId,
          starts_at: at('09:00'),
          ends_at: at('10:00'),
          client_name: 'x',
          client_phone: '+79990000000',
        },
      ],
    ];
    for (const [m, p, body] of probes) {
      const r = await http(m, p, { token: tokenA, body });
      expect(r.status, `${m} ${p}: ${JSON.stringify(r.body)}`).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain('Next');
    }
    const still = await http('GET', apiPaths.booking(B.id, bBooking.id), { token: tokenB });
    expect(still.body.status).toBe('confirmed');
    expect((await http('GET', apiPaths.halls(B.id))).status).toBe(401);
  });

  it('inbound webhook over HTTP: forged → 401, valid → applied once, duplicate replayed', async () => {
    // SSRF guard: loopback targets are refused; a public URL is accepted (deliveries to it just fail and retry)
    const internal = await http('POST', apiPaths.endpoints(A.id), {
      token: tokenA,
      body: { name: 'live', url: 'http://127.0.0.1:9/never' },
    });
    expect(internal.status).toBe(400);
    const ep = await http('POST', apiPaths.endpoints(A.id), {
      token: tokenA,
      body: { name: 'live', url: 'https://crm.example.com/never' },
    });
    expect(ep.status, JSON.stringify(ep.body)).toBe(201);
    const target = await http('POST', apiPaths.bookings(A.id), {
      token: tokenA,
      body: {
        hall_id: A.hallId,
        starts_at: at('22:00'),
        ends_at: at('23:00'),
        client_name: 'Inb',
        client_phone: '+79990001133',
      },
    });
    expect(target.status, JSON.stringify(target.body)).toBe(201);
    const body = JSON.stringify({
      event_id: `live-${runId}`,
      type: 'booking.cancelled',
      booking_id: target.body.id,
      reason: 'CRM',
      occurred_at: new Date().toISOString(),
    });
    const forged = signRequest({
      secret: 'whsec_forged_forged_forged_00',
      id: 'x',
      event: 'x',
      rawBody: body,
    });
    const f = await http('POST', apiPaths.inbound(ep.body.id), { headers: { ...forged }, body });
    expect(f.status).toBe(401);
    const signed = signRequest({
      secret: ep.body.secret,
      id: 'x',
      event: 'booking.cancelled',
      rawBody: body,
    });
    const r1 = await http('POST', apiPaths.inbound(ep.body.id), { headers: { ...signed }, body });
    const r2 = await http('POST', apiPaths.inbound(ep.body.id), { headers: { ...signed }, body });
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual(r1.body);
    expect(r2.headers.get('idempotent-replayed')).toBe('true');
    const b = await http('GET', apiPaths.booking(A.id, target.body.id), { token: tokenA });
    expect(b.body).toMatchObject({ status: 'cancelled', version: target.body.version + 1 });
  });

  it('external API over HTTP: Idempotency-Key replays, reuse with another body → 422, no key → 401', async () => {
    const k = await http('POST', apiPaths.apiKeys(A.id), { token: tokenA, body: { name: 'live' } });
    expect(k.status).toBe(201);
    const body = {
      hall_id: A.hallId,
      starts_at: at('08:00'),
      ends_at: at('09:00'),
      client_name: 'Ext',
      client_phone: '+79990001144',
    };
    // 08:00–09:00 may be taken by the race test above — move to a free day slot instead
    const free = { ...body, starts_at: new Date(`${day}T08:00:00+03:00`).toISOString() };
    const d2 = new Date(Date.parse(free.starts_at) + 86400000);
    const req = {
      ...free,
      starts_at: d2.toISOString(),
      ends_at: new Date(d2.getTime() + 3600000).toISOString(),
    };
    const h = { 'x-api-key': k.body.key, 'idempotency-key': `live-${runId}` };
    const r1 = await http('POST', apiPaths.externalBookings, { headers: h, body: req });
    const r2 = await http('POST', apiPaths.externalBookings, { headers: h, body: req });
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.body.id).toBe(r1.body.id);
    expect(r2.headers.get('idempotent-replayed')).toBe('true');
    const r3 = await http('POST', apiPaths.externalBookings, {
      headers: h,
      body: { ...req, client_name: 'Other' },
    });
    expect(r3.status).toBe(422);
    expect((await http('GET', apiPaths.externalBookings)).status).toBe(401);
  });

  it('a newly registered business integrates with the docker mock CRM both ways (demo link keeps working)', async () => {
    const MOCK = process.env.MOCK_CRM_URL ?? 'http://localhost:4000';
    const mockAuth: Record<string, string> = process.env.MOCK_CRM_ADMIN_PASSWORD
      ? {
          authorization: `Basic ${Buffer.from(`x:${process.env.MOCK_CRM_ADMIN_PASSWORD}`).toString('base64')}`,
        }
      : {};
    const mock = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(`${MOCK}${p}`, {
        method,
        headers: { ...mockAuth, ...(body !== undefined && { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: (await r.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
    const demoBefore = (await mock('GET', '/api/config')).body;

    // The admin UI preset «Мок CRM (docker)» + the steps it shows: paste the secret and the endpoint id, «Сохранить».
    const ep = await http('POST', apiPaths.endpoints(A.id), {
      token: tokenA,
      body: { name: 'Мок CRM', url: 'http://mock-crm:4000/webhooks/hall-booking' },
    });
    expect(ep.status, JSON.stringify(ep.body)).toBe(201);
    const saved = await mock('POST', '/api/config', { secret: ep.body.secret, endpoint_id: ep.body.id });
    expect(saved.status).toBe(200);
    for (let i = 0; i < 3; i += 1) {
      expect((await mock('GET', '/api/config')).body).toMatchObject({ endpoint_id: ep.body.id });
    }

    const created = await http('POST', apiPaths.bookings(A.id), {
      token: tokenA,
      body: {
        hall_id: A.hallId,
        // after the parallel-create window (08:00–19:00) and before the 20:00 cancel test
        starts_at: at('19:00'),
        ends_at: at('20:00'),
        client_name: 'Mock CRM',
        client_phone: '+79990001144',
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    // Outbound: the worker delivers the signed webhook and the mock accepts it.
    let delivered = false;
    for (let i = 0; i < 40 && !delivered; i += 1) {
      // this booking's delivery (events of earlier tests may still be fanning out to the new endpoint)
      const d = await http(
        'GET',
        `${apiPaths.deliveries(A.id)}?endpoint_id=${ep.body.id}&booking_id=${created.body.id}`,
        { token: tokenA },
      );
      delivered = (d.body.items as { status: string }[]).some((x) => x.status === 'delivered');
      if (!delivered) await new Promise((r) => setTimeout(r, 500));
    }
    expect(delivered).toBe(true);
    const events = (await mock('GET', '/api/events')).body.items as {
      booking_id: string;
      endpoint_id: string;
    }[];
    expect(events.find((e) => e.booking_id === created.body.id)).toMatchObject({ endpoint_id: ep.body.id });

    // Inbound: the mock's «Отменить» button for this booking goes back through this business's endpoint.
    const sent = await mock('POST', '/api/send-inbound', {
      type: 'booking.cancelled',
      booking_id: created.body.id,
      reason: 'Отменено в CRM',
    });
    expect(sent.body).toMatchObject({ endpoint_id: ep.body.id });
    expect(sent.body.responses[0].status, JSON.stringify(sent.body)).toBe(200);
    const after = await http('GET', apiPaths.booking(A.id, created.body.id), { token: tokenA });
    expect(after.body).toMatchObject({ status: 'cancelled' });

    // The seeded demo link is still known (its webhooks keep verifying); switch the active link back to it.
    const cfg = (await mock('GET', '/api/config')).body as { links: { endpoint_id: string }[] };
    if (demoBefore.endpoint_id) {
      expect(cfg.links.map((l) => l.endpoint_id)).toContain(demoBefore.endpoint_id);
      await mock('POST', '/api/config', { endpoint_id: demoBefore.endpoint_id });
    }
  });
});
