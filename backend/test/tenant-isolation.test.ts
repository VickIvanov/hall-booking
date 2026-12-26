/**
 * Tenant isolation for auth/business/halls/locations/analytics routes: a member of business A must get 404
 * (never 403 — no existence leak) for every resource of business B, both via B's bid and via A's bid with B's ids,
 * and B's data must be unchanged afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import {
  createBusiness,
  createHall,
  createTestContext,
  createUser,
  type TestContext,
  type TestUser,
} from './helpers';
import type { Business, Hall, Location } from '../src/db/types';

let ctx: TestContext;
let userA: TestUser;
let userB: TestUser;
let A: { business: Business; location: Location; hall: Hall };
let B: { business: Business; location: Location; hall: Hall; location2: Location };

beforeAll(async () => {
  ctx = await createTestContext();
  userA = await createUser(ctx.db);
  userB = await createUser(ctx.db);
  const a = await createBusiness(ctx.db, userA.user.id);
  const b = await createBusiness(ctx.db, userB.user.id);
  A = { ...a, hall: await createHall(ctx.db, a.business, a.location) };
  const location2 = await ctx.db
    .insertInto('locations')
    .values({ business_id: b.business.id, name: 'B2' })
    .returningAll()
    .executeTakeFirstOrThrow();
  B = { ...b, location2, hall: await createHall(ctx.db, b.business, b.location) };
});
afterAll(async () => {
  await ctx?.close();
});

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
interface Case {
  name: string;
  method: Method;
  url: () => string;
  payload?: object;
}

const foreignBidCases: Case[] = [
  { name: 'GET business', method: 'GET', url: () => apiPaths.business(B.business.id) },
  {
    name: 'PATCH business',
    method: 'PATCH',
    url: () => apiPaths.business(B.business.id),
    payload: { name: 'pwned' },
  },
  { name: 'GET locations', method: 'GET', url: () => apiPaths.locations(B.business.id) },
  {
    name: 'POST location',
    method: 'POST',
    url: () => apiPaths.locations(B.business.id),
    payload: { name: 'x' },
  },
  {
    name: 'PATCH location',
    method: 'PATCH',
    url: () => apiPaths.location(B.business.id, B.location2.id),
    payload: { name: 'pwned' },
  },
  { name: 'DELETE location', method: 'DELETE', url: () => apiPaths.location(B.business.id, B.location2.id) },
  { name: 'GET halls', method: 'GET', url: () => apiPaths.halls(B.business.id) },
  { name: 'POST hall', method: 'POST', url: () => apiPaths.halls(B.business.id), payload: { name: 'x' } },
  { name: 'GET hall', method: 'GET', url: () => apiPaths.hall(B.business.id, B.hall.id) },
  {
    name: 'PATCH hall',
    method: 'PATCH',
    url: () => apiPaths.hall(B.business.id, B.hall.id),
    payload: { name: 'pwned' },
  },
  { name: 'DELETE hall', method: 'DELETE', url: () => apiPaths.hall(B.business.id, B.hall.id) },
  {
    name: 'PUT working hours',
    method: 'PUT',
    url: () => apiPaths.hallWorkingHours(B.business.id, B.hall.id),
    payload: { intervals: [] },
  },
  {
    name: 'GET analytics',
    method: 'GET',
    url: () => `${apiPaths.analytics(B.business.id)}?from=2030-01-01&to=2030-01-31`,
  },
];

// A's own bid combined with B's child ids.
const crossIdCases: Case[] = [
  {
    name: 'PATCH B location via A',
    method: 'PATCH',
    url: () => apiPaths.location(A.business.id, B.location2.id),
    payload: { name: 'pwned' },
  },
  {
    name: 'DELETE B location via A',
    method: 'DELETE',
    url: () => apiPaths.location(A.business.id, B.location2.id),
  },
  { name: 'GET B hall via A', method: 'GET', url: () => apiPaths.hall(A.business.id, B.hall.id) },
  {
    name: 'PATCH B hall via A',
    method: 'PATCH',
    url: () => apiPaths.hall(A.business.id, B.hall.id),
    payload: { name: 'pwned' },
  },
  { name: 'DELETE B hall via A', method: 'DELETE', url: () => apiPaths.hall(A.business.id, B.hall.id) },
  {
    name: 'PUT B working hours via A',
    method: 'PUT',
    url: () => apiPaths.hallWorkingHours(A.business.id, B.hall.id),
    payload: { intervals: [] },
  },
  {
    name: 'create hall in A with B location',
    method: 'POST',
    url: () => apiPaths.halls(A.business.id),
    payload: { get location_id() { return B.location.id; }, name: 'x' }, // prettier-ignore
  },
  {
    name: 'move A hall into B location',
    method: 'PATCH',
    url: () => apiPaths.hall(A.business.id, A.hall.id),
    payload: { get location_id() { return B.location.id; } }, // prettier-ignore
  },
];

const call = (c: Case, user: TestUser) =>
  ctx.app.inject({
    method: c.method,
    url: c.url(),
    headers: user.headers,
    ...(c.payload && { payload: JSON.parse(JSON.stringify(c.payload)) }),
  });

describe('tenant isolation', () => {
  it.each(foreignBidCases.map((c) => [c.name, c] as const))('%s of another business → 404', async (_n, c) => {
    const res = await call(c, userA);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it.each(crossIdCases.map((c) => [c.name, c] as const))('%s → 404', async (_n, c) => {
    const res = await call(c, userA);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('unknown/garbage bid → 404/400, anonymous → 401', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.halls('00000000-0000-4000-8000-000000000000'),
      headers: userA.headers,
    });
    expect(res.statusCode).toBe(404);
    const garbage = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.halls('nope'),
      headers: userA.headers,
    });
    // A malformed id never reaches the tenant check: 400 VALIDATION_ERROR (same for every route).
    expect(garbage.statusCode).toBe(400);
    expect(garbage.json().error.code).toBe('VALIDATION_ERROR');
    for (const c of foreignBidCases) {
      const anon = await ctx.app.inject({
        method: c.method,
        url: c.url(),
        ...(c.payload && { payload: c.payload }),
      });
      expect(anon.statusCode, c.name).toBe(401);
    }
  });

  it("B's data is untouched and still fully accessible to B", async () => {
    const business = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.business(B.business.id),
      headers: userB.headers,
    });
    expect(business.json().name).toBe(B.business.name);
    const halls = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.halls(B.business.id),
      headers: userB.headers,
    });
    expect(halls.json().items).toEqual([expect.objectContaining({ id: B.hall.id, name: B.hall.name })]);
    expect(halls.json().items[0].working_hours).toHaveLength(7);
    const locs = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.locations(B.business.id),
      headers: userB.headers,
    });
    expect(
      locs
        .json()
        .items.map((l: { name: string }) => l.name)
        .sort(),
    ).toEqual(['B2', 'Основная локация'].sort());
    const bHalls = await ctx.db
      .selectFrom('halls')
      .select('id')
      .where('business_id', '=', B.business.id)
      .execute();
    expect(bHalls).toHaveLength(1);
    // A's hall did not move
    const aHall = await ctx.db
      .selectFrom('halls')
      .select('location_id')
      .where('id', '=', A.hall.id)
      .executeTakeFirstOrThrow();
    expect(aHall.location_id).toBe(A.location.id);
  });

  it('lists never mix tenants', async () => {
    const list = await ctx.app.inject({ method: 'GET', url: apiPaths.businesses, headers: userA.headers });
    expect(list.json().items.map((b: { id: string }) => b.id)).toEqual([A.business.id]);
    const halls = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.halls(A.business.id),
      headers: userA.headers,
    });
    expect(halls.json().items.map((h: { id: string }) => h.id)).toEqual([A.hall.id]);
    const filtered = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.halls(A.business.id)}?location_id=${B.location.id}`,
      headers: userA.headers,
    });
    // A foreign id in a filter is treated like a foreign id in a path (one contract, see lib/owned.ts).
    expect(filtered.statusCode).toBe(404);
    expect(filtered.json().error.code).toBe('NOT_FOUND');
    const locs = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.locations(A.business.id),
      headers: userA.headers,
    });
    expect(locs.json().items.map((l: { id: string }) => l.id)).toEqual([A.location.id]);
  });
});

describe('member roles', () => {
  it('an admin member runs the calendar but cannot touch settings, webhook secrets or API keys (owner only)', async () => {
    const staff = await createUser(ctx.db);
    await ctx.db
      .insertInto('business_members')
      .values({ business_id: A.business.id, user_id: staff.user.id, role: 'admin' })
      .execute();
    const bid = A.business.id;
    const allowed = [
      { method: 'GET' as const, url: apiPaths.halls(bid) },
      {
        method: 'GET' as const,
        url: `${apiPaths.bookings(bid)}?from=2030-01-01T00:00:00Z&to=2030-01-02T00:00:00Z`,
      },
      { method: 'GET' as const, url: apiPaths.priceRules(bid) },
    ];
    for (const r of allowed) {
      expect((await ctx.app.inject({ ...r, headers: staff.headers })).statusCode, r.url).toBe(200);
    }
    const ownerOnly = [
      { method: 'GET' as const, url: apiPaths.endpoints(bid) },
      {
        method: 'POST' as const,
        url: apiPaths.endpoints(bid),
        payload: { name: 'x', url: 'https://x.example.com/' },
      },
      { method: 'GET' as const, url: apiPaths.apiKeys(bid) },
      { method: 'POST' as const, url: apiPaths.apiKeys(bid), payload: { name: 'x' } },
      { method: 'GET' as const, url: apiPaths.deliveries(bid) },
      { method: 'PATCH' as const, url: apiPaths.business(bid), payload: { name: 'Захват' } },
    ];
    for (const r of ownerOnly) {
      const res = await ctx.app.inject({ ...r, headers: staff.headers });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
    // The owner still has access.
    expect(
      (await ctx.app.inject({ method: 'GET', url: apiPaths.endpoints(bid), headers: userA.headers }))
        .statusCode,
    ).toBe(200);
  });
});
