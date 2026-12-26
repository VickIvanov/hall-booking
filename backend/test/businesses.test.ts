import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { createBusiness, createHall, createTestContext, createUser, type TestContext } from './helpers';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});

type Headers = { authorization: string };
const post = (url: string, headers: Headers, payload: unknown) =>
  ctx.app.inject({ method: 'POST', url, headers, payload: payload as object });
const patch = (url: string, headers: Headers, payload: unknown) =>
  ctx.app.inject({ method: 'PATCH', url, headers, payload: payload as object });
const get = (url: string, headers?: Headers) => ctx.app.inject({ method: 'GET', url, headers });
const del = (url: string, headers: Headers) => ctx.app.inject({ method: 'DELETE', url, headers });

/** Name unique per test run so generated slugs don't collide across tests in this DB. */
let n = 0;
const uniqueName = (base: string) => `${base} ${process.pid}${(n += 1)}`;

describe('POST /businesses', () => {
  it('creates a business with owner membership, default location, transliterated slug and public url', async () => {
    const u = await createUser(ctx.db);
    const name = uniqueName('Студия «Щука» Ёлки');
    const res = await post(apiPaths.businesses, u.headers, { name });
    expect(res.statusCode).toBe(201);
    const b = res.json();
    expect(b.slug).toBe(`studiya-schuka-elki-${name.split(' ').at(-1)}`);
    expect(b).toMatchObject({
      name,
      timezone: 'Europe/Moscow',
      currency: 'RUB',
      cancel_policy_hours: 0,
      role: 'owner',
      public_url: `${ctx.config.PUBLIC_WEB_URL}/b/${b.slug}`,
    });
    expect(b.created_at).toMatch(/Z$/);

    const locs = await get(apiPaths.locations(b.id), u.headers);
    expect(locs.json().items).toEqual([
      { id: expect.any(String), name: 'Основная локация', address: null, halls_count: 0 },
    ]);
    const me = await get(apiPaths.me, u.headers);
    expect(me.json().memberships).toEqual([{ business_id: b.id, name, slug: b.slug, role: 'owner' }]);
  });

  it('generates unique slugs for equal names: base, base-2, base-3', async () => {
    const u = await createUser(ctx.db);
    const name = uniqueName('Зал');
    const slugs: string[] = [];
    for (let i = 0; i < 3; i += 1)
      slugs.push((await post(apiPaths.businesses, u.headers, { name })).json().slug);
    const base = slugs[0]!;
    expect(slugs).toEqual([base, `${base}-2`, `${base}-3`]);
  });

  it('parallel creation with the same name never fails and yields distinct slugs', async () => {
    const u = await createUser(ctx.db);
    const name = uniqueName('Гонка');
    const results = await Promise.all(
      Array.from({ length: 6 }, () => post(apiPaths.businesses, u.headers, { name })),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array(6).fill(201));
    const slugs = new Set(results.map((r) => r.json().slug));
    expect(slugs.size).toBe(6);
  });

  it('falls back to a valid slug for names without latin/cyrillic letters', async () => {
    const u = await createUser(ctx.db);
    const res = await post(apiPaths.businesses, u.headers, { name: '★★★' });
    expect(res.statusCode).toBe(201);
    expect(res.json().slug).toMatch(/^studio(-\d+)?$/);
  });

  it('accepts an explicit slug (normalized to lowercase); taken → 409 SLUG_TAKEN; invalid → 400', async () => {
    const u = await createUser(ctx.db);
    const slug = `My-Slug-${process.pid}`;
    const ok = await post(apiPaths.businesses, u.headers, {
      name: 'X',
      slug,
      timezone: 'Asia/Yekaterinburg',
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ slug: slug.toLowerCase(), timezone: 'Asia/Yekaterinburg' });

    const taken = await post(apiPaths.businesses, u.headers, { name: 'Y', slug });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.code).toBe('SLUG_TAKEN');

    for (const bad of ['ab', 'with space', '-dash', 'кириллица', 'a'.repeat(64)]) {
      const r = await post(apiPaths.businesses, u.headers, { name: 'Z', slug: bad });
      expect(r.statusCode, bad).toBe(400);
      expect(r.json().error.code).toBe('VALIDATION_ERROR');
    }
    const badTz = await post(apiPaths.businesses, u.headers, { name: 'Z', timezone: 'Mars/Olympus' });
    expect(badTz.statusCode).toBe(400);
    const noName = await post(apiPaths.businesses, u.headers, { name: '   ' });
    expect(noName.statusCode).toBe(400);
  });

  it('requires auth', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: apiPaths.businesses, payload: { name: 'X' } });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /businesses and slug-check', () => {
  it('lists only businesses the user is a member of, with role', async () => {
    const a = await createUser(ctx.db);
    const b = await createUser(ctx.db);
    const { business: b1 } = await createBusiness(ctx.db, a.user.id);
    const { business: b2 } = await createBusiness(ctx.db, b.user.id);
    await ctx.db
      .insertInto('business_members')
      .values({ business_id: b2.id, user_id: a.user.id, role: 'admin' })
      .execute();
    await createBusiness(ctx.db, b.user.id);

    const res = await get(apiPaths.businesses, a.headers);
    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((x: { id: string; role: string }) => [x.id, x.role])).toEqual([
      [b1.id, 'owner'],
      [b2.id, 'admin'],
    ]);
    expect((await get(apiPaths.businesses)).statusCode).toBe(401);
  });

  it('slug-check reports validity and availability', async () => {
    const u = await createUser(ctx.db);
    const { business } = await createBusiness(ctx.db, u.user.id);
    const check = async (slug: string) =>
      (await get(`${apiPaths.slugCheck}?slug=${encodeURIComponent(slug)}`, u.headers)).json();
    expect(await check(business.slug)).toEqual({ slug: business.slug, valid: true, available: false });
    expect(await check(` FREE-${process.pid}-x `)).toEqual({
      slug: `free-${process.pid}-x`,
      valid: true,
      available: true,
    });
    expect(await check('a')).toEqual({ slug: 'a', valid: false, available: false });
  });
});

describe('business settings', () => {
  it('GET returns settings; PATCH updates name, slug, timezone, cancel policy', async () => {
    const u = await createUser(ctx.db);
    const { business } = await createBusiness(ctx.db, u.user.id);
    const got = await get(apiPaths.business(business.id), u.headers);
    expect(got.statusCode).toBe(200);
    expect(got.json()).toMatchObject({ id: business.id, slug: business.slug, role: 'owner' });

    const newSlug = `renamed-${process.pid}`;
    const res = await patch(apiPaths.business(business.id), u.headers, {
      name: 'Новое имя',
      slug: newSlug,
      timezone: 'Europe/Kaliningrad',
      cancel_policy_hours: 24,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      name: 'Новое имя',
      slug: newSlug,
      timezone: 'Europe/Kaliningrad',
      cancel_policy_hours: 24,
      public_url: `${ctx.config.PUBLIC_WEB_URL}/b/${newSlug}`,
    });
    const empty = await patch(apiPaths.business(business.id), u.headers, {});
    expect(empty.statusCode).toBe(200);
    expect(empty.json().name).toBe('Новое имя');
  });

  it('PATCH validation: taken slug 409, bad tz/policy 400', async () => {
    const u = await createUser(ctx.db);
    const { business } = await createBusiness(ctx.db, u.user.id);
    const { business: other } = await createBusiness(ctx.db, u.user.id);
    const taken = await patch(apiPaths.business(business.id), u.headers, { slug: other.slug });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.code).toBe('SLUG_TAKEN');
    expect(
      (await patch(apiPaths.business(business.id), u.headers, { timezone: 'Nope/Nope' })).statusCode,
    ).toBe(400);
    expect(
      (await patch(apiPaths.business(business.id), u.headers, { cancel_policy_hours: -1 })).statusCode,
    ).toBe(400);
    expect(
      (await patch(apiPaths.business(business.id), u.headers, { cancel_policy_hours: 721 })).statusCode,
    ).toBe(400);
    // re-saving the own slug is fine
    expect((await patch(apiPaths.business(business.id), u.headers, { slug: business.slug })).statusCode).toBe(
      200,
    );
  });

  it('PATCH settings is owner-only (admin member → 403, but admin can read)', async () => {
    const owner = await createUser(ctx.db);
    const admin = await createUser(ctx.db);
    const { business } = await createBusiness(ctx.db, owner.user.id);
    await ctx.db
      .insertInto('business_members')
      .values({ business_id: business.id, user_id: admin.user.id, role: 'admin' })
      .execute();
    expect((await get(apiPaths.business(business.id), admin.headers)).json().role).toBe('admin');
    const res = await patch(apiPaths.business(business.id), admin.headers, { name: 'hack' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });
});

describe('locations', () => {
  it('CRUD with halls_count; cannot delete the last one or one with halls', async () => {
    const u = await createUser(ctx.db);
    const { business, location } = await createBusiness(ctx.db, u.user.id);
    await createHall(ctx.db, business, location);

    const created = await post(apiPaths.locations(business.id), u.headers, {
      name: ' Филиал ',
      address: 'ул. Ленина, 1',
    });
    expect(created.statusCode).toBe(201);
    const loc = created.json();
    expect(loc).toMatchObject({ name: 'Филиал', address: 'ул. Ленина, 1', halls_count: 0 });

    const list = await get(apiPaths.locations(business.id), u.headers);
    expect(list.json().items.map((l: { id: string; halls_count: number }) => [l.id, l.halls_count])).toEqual([
      [location.id, 1],
      [loc.id, 0],
    ]);

    const upd = await patch(apiPaths.location(business.id, loc.id), u.headers, { address: null });
    expect(upd.statusCode).toBe(200);
    expect(upd.json()).toMatchObject({ name: 'Филиал', address: null });
    expect((await patch(apiPaths.location(business.id, loc.id), u.headers, { name: '' })).statusCode).toBe(
      400,
    );

    const withHalls = await del(apiPaths.location(business.id, location.id), u.headers);
    expect(withHalls.statusCode).toBe(409);
    expect(withHalls.json().error.code).toBe('HAS_DEPENDENTS');

    expect((await del(apiPaths.location(business.id, loc.id), u.headers)).statusCode).toBe(204);
    expect((await del(apiPaths.location(business.id, loc.id), u.headers)).statusCode).toBe(404);

    // move the hall away is impossible now (single location); remove hall then try deleting the last location
    await ctx.db.deleteFrom('halls').where('business_id', '=', business.id).execute();
    const last = await del(apiPaths.location(business.id, location.id), u.headers);
    expect(last.statusCode).toBe(409);
    expect(last.json().error.code).toBe('HAS_DEPENDENTS');
  });

  it('unknown location id → 404', async () => {
    const u = await createUser(ctx.db);
    const { business } = await createBusiness(ctx.db, u.user.id);
    const id = '00000000-0000-4000-8000-000000000000';
    expect((await patch(apiPaths.location(business.id, id), u.headers, { name: 'x' })).statusCode).toBe(404);
    expect((await patch(apiPaths.location(business.id, id), u.headers, {})).statusCode).toBe(404);
    expect((await del(apiPaths.location(business.id, id), u.headers)).statusCode).toBe(404);
    expect((await del(apiPaths.location(business.id, 'not-a-uuid'), u.headers)).statusCode).toBe(400);
  });
});
