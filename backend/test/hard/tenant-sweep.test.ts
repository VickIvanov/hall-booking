/**
 * Tenant isolation sweep over EVERY admin route, discovered from the OpenAPI document (a new route without a case
 * here fails the coverage test). Business A's owner attacks business B:
 *  1. B's bid in the URL                         → 404 NOT_FOUND, no B data in the body;
 *  2. A's bid with B's entity id                 → 404 NOT_FOUND;
 *  3. A's bid with B's ids inside bodies/queries → 404 or an empty result, never B's data;
 *  4. a user with no business / anonymous        → 404 / 401;
 *  5. other channels: A's API key, A's inbound endpoint, client cabinet.
 * Positive controls prove the ids are real (B's owner reads them with 200), and a full snapshot of B's rows is
 * compared before and after the attack.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import type { TestContext } from '../helpers';
import { createUser, type TestUser } from '../helpers';
import { keepSessionsAlive } from '../bookings-fixtures';
import { fakeFetch, makeWorker } from '../integrations-fixtures';
import {
  adminCreate,
  bookingPayload,
  createEndpoint,
  createHardContext,
  createWorld,
  errCode,
  inbound,
  msk,
  NOW,
  type Res,
  type World,
} from './hard-helpers';

let ctx: TestContext;
let A: World;
let B: World;
let stranger: TestUser;
let aKey: string;
let aEndpoint: { id: string; secret: string };
const ids: Record<string, string> = {};
const aIds: Record<string, string> = {};
let bClient: TestUser;

async function ok(r: Res, status = 201) {
  if (r.statusCode !== status) throw new Error(`setup ${r.statusCode}: ${r.body}`);
  return r.json();
}

/** Every kind of entity a business owns, created through the API. */
async function populate(w: World, out: Record<string, string>, tag: string) {
  const h = w.owner.headers;
  const bid = w.business.id;
  out.hall = w.halls[0]!.id;
  out.location = (
    await ok(
      await ctx.app.inject({
        method: 'POST',
        url: apiPaths.locations(bid),
        headers: h,
        payload: { name: `Loc ${tag}` },
      }),
    )
  ).id;
  out.priceRule = (
    await ok(
      await ctx.app.inject({
        method: 'POST',
        url: apiPaths.priceRules(bid),
        headers: h,
        payload: {
          hall_id: out.hall,
          name: `Rule ${tag}`,
          weekdays: [1, 2, 3],
          time_from: '10:00',
          time_to: '12:00',
          price_per_hour: 777700,
          priority: 1,
        },
      }),
    )
  ).id;
  out.discount = (
    await ok(
      await ctx.app.inject({
        method: 'POST',
        url: apiPaths.durationDiscounts(bid),
        headers: h,
        payload: { min_duration_min: 180, percent: 7 },
      }),
    )
  ).id;
  out.promo = (
    await ok(
      await ctx.app.inject({
        method: 'POST',
        url: apiPaths.promoCodes(bid),
        headers: h,
        payload: { code: `PROMO${tag}`, percent: 5 },
      }),
    )
  ).id;
  out.booking = (
    await ok(
      await adminCreate(
        ctx,
        w,
        bookingPayload(out.hall, '2030-01-08', '10:00', '12:00', {
          client_name: `Secret ${tag}`,
          client_phone: tag === 'B' ? '+79995550101' : '+79995550202',
        }),
      ),
    )
  ).id;
  const series = await ok(
    await ctx.app.inject({
      method: 'POST',
      url: apiPaths.series(bid),
      headers: h,
      payload: {
        hall_id: out.hall,
        first_starts_at: msk('2030-01-09', '18:00'),
        duration_min: 60,
        count: 2,
        client_name: `Group ${tag}`,
        client_phone: '+79995550303',
      },
    }),
  );
  out.series = series.series_id ?? series.id ?? series.series?.id;
  const ep = await createEndpoint(ctx, w);
  out.endpoint = ep.id;
  out.endpointSecret = ep.secret;
  const key = await ok(
    await ctx.app.inject({
      method: 'POST',
      url: apiPaths.apiKeys(bid),
      headers: h,
      payload: { name: `Key ${tag}` },
    }),
  );
  out.apiKey = key.api_key.id;
  out.apiKeyRaw = key.key;
}

beforeAll(async () => {
  ctx = await createHardContext(10);
  ctx.clock.current = NOW;
  A = await createWorld(ctx, { halls: 1 });
  B = await createWorld(ctx, { halls: 1 });
  await populate(A, aIds, 'A');
  await populate(B, ids, 'B');
  // deliveries for both tenants
  const { fetch } = fakeFetch(() => 500);
  const worker = makeWorker(ctx, { fetch, now: () => ctx.clock.now() });
  await worker.tick();
  const d = await ctx.db.selectFrom('webhook_deliveries').select(['id', 'business_id']).execute();
  ids.delivery = d.find((x) => x.business_id === B.business.id)!.id;
  aIds.delivery = d.find((x) => x.business_id === A.business.id)!.id;
  // an inbound event stored for B
  const r = await ctx.app.inject(
    inbound(
      { id: ids.endpoint!, secret: ids.endpointSecret! },
      {
        event_id: 'b-evt',
        type: 'booking.status_changed',
        booking_id: ids.booking,
        status: 'pending',
        occurred_at: NOW.toISOString(),
      },
    ),
  );
  expect(r.statusCode, r.body).toBe(200);
  stranger = await createUser(ctx.db);
  bClient = await createUser(ctx.db, { phone: '+79995550101' }); // B's booking client
  await keepSessionsAlive(ctx.db);
  aKey = aIds.apiKeyRaw!;
  aEndpoint = { id: aIds.endpoint!, secret: aIds.endpointSecret! };
  expect(ids.series).toBeTruthy();
});
afterAll(async () => {
  await ctx?.close();
});

/** Strings that must never appear in a response to A. */
function bSecrets(): string[] {
  return [
    B.business.id,
    B.business.slug,
    B.business.name,
    B.halls[0]!.id,
    'Secret B',
    'Group B',
    '+79995550101',
    ...[
      'location',
      'priceRule',
      'discount',
      'promo',
      'booking',
      'series',
      'endpoint',
      'delivery',
      'apiKey',
      'endpointSecret',
    ].map((k) => ids[k]!),
    'PROMOB',
  ];
}
function expectNoLeak(r: Res, label: string) {
  for (const s of bSecrets()) expect(r.body.includes(s), `${label} leaks ${s}: ${r.body}`).toBe(false);
}

async function snapshotB() {
  const bid = B.business.id;
  const tables = [
    'businesses',
    'business_members',
    'locations',
    'halls',
    'price_rules',
    'duration_discounts',
    'promo_codes',
    'bookings',
    'booking_series',
    'outbox_events',
    'integration_endpoints',
    'webhook_deliveries',
    'inbound_events',
    'api_keys',
  ] as const;
  const out: Record<string, unknown> = {};
  for (const t of tables) {
    const col = t === 'businesses' ? 'id' : 'business_id';
    out[t] = await ctx.db
      .selectFrom(t)
      .selectAll()
      .where(col as never, '=', bid as never)
      .orderBy(t === 'business_members' ? ('user_id' as never) : ('id' as never))
      .execute();
  }
  out.hours = await ctx.db
    .selectFrom('hall_working_hours')
    .selectAll()
    .where('hall_id', '=', B.halls[0]!.id)
    .orderBy('weekday')
    .orderBy('opens_at')
    .execute();
  return JSON.parse(JSON.stringify(out));
}

// ── route table: every admin route ({bid}) with a body/query that would succeed for an authorized member ──

type Kind =
  | 'location'
  | 'hall'
  | 'priceRule'
  | 'discount'
  | 'promo'
  | 'booking'
  | 'series'
  | 'endpoint'
  | 'delivery'
  | 'apiKey';
interface RouteCase {
  kind?: Kind;
  query?: (t: Record<string, string>) => string;
  body?: (t: Record<string, string>) => object | undefined;
}
const KEY = (m: string, p: string) => `${m} ${p}`;
const P = '/api/v1/businesses/{bid}';
const day = '2030-01-08';
const routes: Record<string, RouteCase> = {
  [KEY('GET', P)]: {},
  [KEY('PATCH', P)]: { body: () => ({ name: 'pwned', cancel_policy_hours: 1 }) },
  [KEY('GET', `${P}/locations`)]: {},
  [KEY('POST', `${P}/locations`)]: { body: () => ({ name: 'pwned' }) },
  [KEY('PATCH', `${P}/locations/{id}`)]: { kind: 'location', body: () => ({ name: 'pwned' }) },
  [KEY('DELETE', `${P}/locations/{id}`)]: { kind: 'location' },
  [KEY('GET', `${P}/halls`)]: {},
  [KEY('POST', `${P}/halls`)]: { body: () => ({ name: 'pwned' }) },
  [KEY('GET', `${P}/halls/{id}`)]: { kind: 'hall' },
  [KEY('PATCH', `${P}/halls/{id}`)]: { kind: 'hall', body: () => ({ name: 'pwned' }) },
  [KEY('DELETE', `${P}/halls/{id}`)]: { kind: 'hall' },
  [KEY('PUT', `${P}/halls/{id}/working-hours`)]: { kind: 'hall', body: () => ({ intervals: [] }) },
  [KEY('GET', `${P}/analytics`)]: { query: () => 'from=2030-01-01&to=2030-01-31' },
  [KEY('GET', `${P}/price-rules`)]: {},
  [KEY('POST', `${P}/price-rules`)]: {
    body: () => ({ weekdays: [1], time_from: '10:00', time_to: '11:00', price_per_hour: 1 }),
  },
  [KEY('PATCH', `${P}/price-rules/{id}`)]: { kind: 'priceRule', body: () => ({ price_per_hour: 1 }) },
  [KEY('DELETE', `${P}/price-rules/{id}`)]: { kind: 'priceRule' },
  [KEY('GET', `${P}/duration-discounts`)]: {},
  [KEY('POST', `${P}/duration-discounts`)]: { body: () => ({ min_duration_min: 60, percent: 99 }) },
  [KEY('PATCH', `${P}/duration-discounts/{id}`)]: { kind: 'discount', body: () => ({ percent: 99 }) },
  [KEY('DELETE', `${P}/duration-discounts/{id}`)]: { kind: 'discount' },
  [KEY('GET', `${P}/promo-codes`)]: {},
  [KEY('POST', `${P}/promo-codes`)]: { body: () => ({ code: 'PWNED', percent: 100 }) },
  [KEY('PATCH', `${P}/promo-codes/{id}`)]: { kind: 'promo', body: () => ({ percent: 100 }) },
  [KEY('DELETE', `${P}/promo-codes/{id}`)]: { kind: 'promo' },
  [KEY('POST', `${P}/quote`)]: {
    body: (t) => ({ hall_id: t.hall, starts_at: msk(day, '14:00'), ends_at: msk(day, '15:00') }),
  },
  [KEY('GET', `${P}/bookings`)]: {
    query: () =>
      `from=${encodeURIComponent(msk(day, '00:00'))}&to=${encodeURIComponent(msk('2030-01-10', '00:00'))}`,
  },
  [KEY('POST', `${P}/bookings`)]: { body: (t) => bookingPayload(t.hall!, day, '15:00', '16:00') },
  [KEY('GET', `${P}/bookings/{id}`)]: { kind: 'booking' },
  [KEY('PATCH', `${P}/bookings/{id}`)]: { kind: 'booking', body: () => ({ version: 1, comment: 'pwned' }) },
  [KEY('POST', `${P}/bookings/{id}/cancel`)]: { kind: 'booking', body: () => ({ reason: 'pwned' }) },
  [KEY('PATCH', `${P}/bookings/{id}/payment-status`)]: {
    kind: 'booking',
    body: () => ({ payment_status: 'refunded' }),
  },
  [KEY('GET', `${P}/availability`)]: { query: () => `date=${day}` },
  [KEY('POST', `${P}/series`)]: {
    body: (t) => ({
      hall_id: t.hall,
      first_starts_at: msk('2030-01-10', '18:00'),
      duration_min: 60,
      count: 2,
      client_name: 'x',
      client_phone: '+79990000000',
    }),
  },
  [KEY('GET', `${P}/series/{id}`)]: { kind: 'series' },
  [KEY('POST', `${P}/series/{id}/cancel`)]: { kind: 'series', body: () => ({ reason: 'pwned' }) },
  [KEY('GET', `${P}/integrations/endpoints`)]: {},
  [KEY('POST', `${P}/integrations/endpoints`)]: {
    body: () => ({ name: 'pwned', url: 'http://evil.invalid/' }),
  },
  [KEY('PATCH', `${P}/integrations/endpoints/{id}`)]: {
    kind: 'endpoint',
    body: () => ({ url: 'http://evil.invalid/' }),
  },
  [KEY('DELETE', `${P}/integrations/endpoints/{id}`)]: { kind: 'endpoint' },
  [KEY('GET', `${P}/integrations/endpoints/{id}/secret`)]: { kind: 'endpoint' },
  [KEY('POST', `${P}/integrations/endpoints/{id}/rotate-secret`)]: { kind: 'endpoint' },
  [KEY('GET', `${P}/integrations/deliveries`)]: {},
  [KEY('GET', `${P}/integrations/deliveries/{id}`)]: { kind: 'delivery' },
  [KEY('POST', `${P}/integrations/deliveries/{id}/retry`)]: { kind: 'delivery' },
  [KEY('GET', `${P}/integrations/inbound-events`)]: {},
  [KEY('GET', `${P}/integrations/api-keys`)]: {},
  [KEY('POST', `${P}/integrations/api-keys`)]: { body: () => ({ name: 'pwned' }) },
  [KEY('POST', `${P}/integrations/api-keys/{id}/revoke`)]: { kind: 'apiKey' },
};

function adminRoutesFromSpec(): string[] {
  const spec = ctx.app.swagger() as { paths: Record<string, Record<string, unknown>> };
  const out: string[] = [];
  for (const [path, ops] of Object.entries(spec.paths)) {
    if (!path.includes('{bid}')) continue;
    for (const m of Object.keys(ops)) out.push(KEY(m.toUpperCase(), path));
  }
  return out.sort();
}

function build(key: string, bid: string, entity: Record<string, string>, idOverride?: string) {
  const [method, template] = key.split(' ') as [string, string];
  const c = routes[key]!;
  let url = template.replace('{bid}', bid);
  if (c.kind) url = url.replace('{id}', idOverride ?? entity[c.kind]!);
  if (c.query) url += `?${c.query(entity)}`;
  const body = c.body?.(entity);
  return {
    method: method as 'GET',
    url,
    ...(body !== undefined ? { payload: body } : method === 'POST' ? { payload: {} } : {}),
  };
}

describe('tenant sweep over every admin route', () => {
  it('the route table covers exactly the admin routes of the OpenAPI document', () => {
    expect(Object.keys(routes).sort()).toEqual(adminRoutesFromSpec());
  });

  it('positive control: B’s owner can read every B entity used below', async () => {
    for (const key of Object.keys(routes).filter((k) => k.startsWith('GET'))) {
      const r = await ctx.app.inject({ ...build(key, B.business.id, ids), headers: B.owner.headers });
      expect(r.statusCode, `${key}: ${r.body}`).toBe(200);
    }
  });

  it('A’s owner with B’s bid → 404 on every route, nothing leaks, B unchanged', async () => {
    const before = await snapshotB();
    for (const key of Object.keys(routes)) {
      // bodies reference B's own entities so that only the membership check can stop the request
      const r = await ctx.app.inject({ ...build(key, B.business.id, ids), headers: A.owner.headers });
      expect(r.statusCode, `${key}: ${r.body}`).toBe(404);
      expect(errCode(r)).toBe('NOT_FOUND');
      expectNoLeak(r, key);
    }
    expect(await snapshotB()).toEqual(before);
  });

  it('A’s owner with A’s bid and B’s entity ids → 404 on every {id} route, B unchanged', async () => {
    const before = await snapshotB();
    for (const key of Object.keys(routes).filter((k) => routes[k]!.kind)) {
      const kind = routes[key]!.kind!;
      const r = await ctx.app.inject({
        ...build(key, A.business.id, aIds, ids[kind]),
        headers: A.owner.headers,
      });
      expect(r.statusCode, `${key}: ${r.body}`).toBe(404);
      expect(errCode(r)).toBe('NOT_FOUND');
      expectNoLeak(r, key);
    }
    expect(await snapshotB()).toEqual(before);
  });

  it('a logged-in user without any business → 404 everywhere; anonymous → 401 everywhere', async () => {
    const before = await snapshotB();
    for (const key of Object.keys(routes)) {
      const r1 = await ctx.app.inject({ ...build(key, B.business.id, ids), headers: stranger.headers });
      expect(r1.statusCode, `${key}: ${r1.body}`).toBe(404);
      expectNoLeak(r1, key);
      const r2 = await ctx.app.inject({ ...build(key, B.business.id, ids) });
      expect(r2.statusCode, `${key}: ${r2.body}`).toBe(401);
      expectNoLeak(r2, key);
    }
    expect(await snapshotB()).toEqual(before);
  });

  it('B’s ids smuggled in bodies and queries under A’s bid → 404 or empty, never B data', async () => {
    const before = await snapshotB();
    const bid = A.business.id;
    const h = A.owner.headers;
    const bHall = ids.hall!;
    const notFound: {
      name: string;
      req: { method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: object };
    }[] = [
      {
        name: 'create booking in B hall',
        req: {
          method: 'POST',
          url: apiPaths.bookings(bid),
          payload: bookingPayload(bHall, day, '17:00', '18:00'),
        },
      },
      {
        name: 'quote B hall',
        req: {
          method: 'POST',
          url: apiPaths.adminQuote(bid),
          payload: { hall_id: bHall, starts_at: msk(day, '14:00'), ends_at: msk(day, '15:00') },
        },
      },
      {
        name: 'series in B hall',
        req: {
          method: 'POST',
          url: apiPaths.series(bid),
          payload: {
            hall_id: bHall,
            first_starts_at: msk('2030-01-11', '18:00'),
            duration_min: 60,
            count: 2,
            client_name: 'x',
            client_phone: '+79990000000',
          },
        },
      },
      {
        name: 'price rule for B hall',
        req: {
          method: 'POST',
          url: apiPaths.priceRules(bid),
          payload: { hall_id: bHall, weekdays: [1], time_from: '10:00', time_to: '11:00', price_per_hour: 1 },
        },
      },
      {
        name: 'patch rule to B hall',
        req: { method: 'PATCH', url: apiPaths.priceRule(bid, aIds.priceRule!), payload: { hall_id: bHall } },
      },
      {
        name: 'discount for B hall',
        req: {
          method: 'POST',
          url: apiPaths.durationDiscounts(bid),
          payload: { hall_id: bHall, min_duration_min: 60, percent: 5 },
        },
      },
      {
        name: 'patch discount to B hall',
        req: {
          method: 'PATCH',
          url: apiPaths.durationDiscount(bid, aIds.discount!),
          payload: { hall_id: bHall },
        },
      },
      {
        name: 'hall in B location',
        req: { method: 'POST', url: apiPaths.halls(bid), payload: { name: 'x', location_id: ids.location } },
      },
      {
        name: 'move hall to B location',
        req: { method: 'PATCH', url: apiPaths.hall(bid, aIds.hall!), payload: { location_id: ids.location } },
      },
      {
        name: 'move A booking into B hall',
        req: {
          method: 'PATCH',
          url: apiPaths.booking(bid, aIds.booking!),
          payload: { version: 1, hall_id: bHall },
        },
      },
      {
        name: 'availability of B hall',
        req: { method: 'GET', url: `${apiPaths.adminAvailability(bid)}?date=${day}&hall_id=${bHall}` },
      },
    ];
    for (const c of notFound) {
      const r = await ctx.app.inject({ ...c.req, headers: h });
      expect(r.statusCode, `${c.name}: ${r.body}`).toBe(404);
      expectNoLeak(r, c.name);
    }
    const foreignFilters = [
      `${apiPaths.bookings(bid)}?from=${encodeURIComponent(msk(day, '00:00'))}&to=${encodeURIComponent(msk('2030-01-10', '00:00'))}&hall_id=${bHall}`,
      `${apiPaths.deliveries(bid)}?endpoint_id=${ids.endpoint}`,
      `${apiPaths.deliveries(bid)}?booking_id=${ids.booking}`,
      `${apiPaths.inboundEvents(bid)}?endpoint_id=${ids.endpoint}`,
      `${apiPaths.halls(bid)}?location_id=${ids.location}`,
      `${apiPaths.priceRules(bid)}?hall_id=${bHall}`,
    ];
    // Contract (lib/owned.ts): a foreign id used as a list filter is 404 NOT_FOUND, exactly like in a path.
    for (const url of foreignFilters) {
      const r = await ctx.app.inject({ method: 'GET', url, headers: h });
      expect(r.statusCode, `${url}: ${r.body}`).toBe(404);
      expect(r.json().error.code).toBe('NOT_FOUND');
      expectNoLeak(r, url);
    }
    // …and so is an id that exists nowhere.
    const ghost = '00000000-0000-4000-8000-000000000000';
    for (const url of [
      `${apiPaths.deliveries(bid)}?endpoint_id=${ghost}`,
      `${apiPaths.halls(bid)}?location_id=${ghost}`,
      `${apiPaths.priceRules(bid)}?hall_id=${ghost}`,
    ]) {
      expect((await ctx.app.inject({ method: 'GET', url, headers: h })).statusCode, url).toBe(404);
    }
    expect(await snapshotB()).toEqual(before);
  });
});

describe('other channels', () => {
  it('A’s API key cannot read, list or change B’s bookings', async () => {
    const before = await snapshotB();
    const h = { 'x-api-key': aKey };
    const get = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.externalBooking(ids.booking!),
      headers: h,
    });
    expect(get.statusCode).toBe(404);
    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(ids.booking!),
      headers: h,
      payload: { version: 1, status: 'cancelled' },
    });
    expect(patch.statusCode).toBe(404);
    const list = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.externalBookings}?hall_id=${ids.hall}`,
      headers: h,
    });
    expect(list.statusCode).toBe(404);
    const all = await ctx.app.inject({ method: 'GET', url: apiPaths.externalBookings, headers: h });
    for (const r of [get, patch, list, all]) expectNoLeak(r, 'external');
    const create = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.externalBookings,
      headers: h,
      payload: bookingPayload(ids.hall!, day, '19:00', '20:00'),
    });
    expect(create.statusCode).toBe(404);
    expect(await snapshotB()).toEqual(before);
  });

  it('A’s inbound endpoint cannot touch B’s booking (by id or by B’s external_ref); B’s secret does not sign for A', async () => {
    await ctx.db
      .updateTable('bookings')
      .set({ external_ref: 'shared-ref' })
      .where('id', '=', ids.booking!)
      .execute();
    const before = await snapshotB();
    const byId = await ctx.app.inject(
      inbound(aEndpoint, {
        event_id: 'x-1',
        type: 'booking.cancelled',
        booking_id: ids.booking,
        occurred_at: NOW.toISOString(),
      }),
    );
    expect(byId.statusCode).toBe(404);
    const byRef = await ctx.app.inject(
      inbound(aEndpoint, {
        event_id: 'x-2',
        type: 'booking.cancelled',
        external_ref: 'shared-ref',
        occurred_at: NOW.toISOString(),
      }),
    );
    expect(byRef.statusCode).toBe(404);
    // signed with B's secret for A's endpoint → signature invalid
    const forged = await ctx.app.inject(
      inbound(
        aEndpoint,
        {
          event_id: 'x-3',
          type: 'booking.cancelled',
          booking_id: aIds.booking,
          occurred_at: NOW.toISOString(),
        },
        { secret: ids.endpointSecret },
      ),
    );
    expect(forged.statusCode).toBe(401);
    for (const r of [byId, byRef, forged]) expectNoLeak(r, 'inbound');
    // stored outcomes of A's endpoint belong to A
    const stored = await ctx.db
      .selectFrom('inbound_events')
      .select('business_id')
      .where('endpoint_id', '=', aEndpoint.id)
      .execute();
    expect(stored.every((s) => s.business_id === A.business.id)).toBe(true);
    const after = await snapshotB();
    expect(after).toEqual(before);
  });

  it('client cabinet: a client sees and cancels only own bookings', async () => {
    const before = await snapshotB();
    const other = await createUser(ctx.db);
    await keepSessionsAlive(ctx.db);
    const mine = await ctx.app.inject({ method: 'GET', url: apiPaths.myBookings, headers: other.headers });
    expect(mine.json().items).toEqual([]);
    const cancel = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(ids.booking!),
      headers: other.headers,
      payload: {},
    });
    expect(cancel.statusCode).toBe(404);
    // A's owner is not B's client either
    const cancel2 = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(ids.booking!),
      headers: A.owner.headers,
      payload: {},
    });
    expect(cancel2.statusCode).toBe(404);
    expect(await snapshotB()).toEqual(before);
    // positive control: B's actual client sees it
    const own = await ctx.app.inject({ method: 'GET', url: apiPaths.myBookings, headers: bClient.headers });
    expect(own.json().items.map((x: { id: string }) => x.id)).toContain(ids.booking);
  });

  it('public availability of B exposes no client data', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.publicAvailability(B.business.slug)}?date=${day}`,
    });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain('Secret B');
    expect(r.body).not.toContain('+79995550101');
    expect(r.body).not.toContain(ids.booking!);
    expect(r.json().halls[0].busy.length).toBeGreaterThan(0);
  });
});
