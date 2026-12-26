import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiPaths, calculatePrice, type QuoteResponse } from '@hb/shared';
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
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});
beforeEach(() => {
  ctx.clock.current = null; // real time (sessions are valid 30 days from now); bookings below are in 2030
});
const DAY_MS = 86_400_000;
const fromNow = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();

const MISSING = '00000000-0000-4000-8000-000000000000';

interface Tenant {
  owner: TestUser;
  business: Business;
  location: Location;
  hall: Hall;
}

async function tenant(opts: { timezone?: string } = {}): Promise<Tenant> {
  const owner = await createUser(ctx.db);
  const { business, location } = await createBusiness(ctx.db, owner.user.id, opts);
  const hall = await createHall(ctx.db, business, location, { base_price_per_hour: 100_000 });
  return { owner, business, location, hall };
}

function call(
  t: { owner: TestUser },
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
) {
  return ctx.app.inject({ method, url, headers: t.owner.headers, ...(payload ? { payload } : {}) });
}

describe('price rules CRUD', () => {
  it('creates, lists (incl. ?hall_id filter), updates and deletes', async () => {
    const t = await tenant();
    const otherHall = await createHall(ctx.db, t.business, t.location, { name: 'Второй' });

    const general = await call(t, 'POST', apiPaths.priceRules(t.business.id), {
      name: 'Вечер',
      weekdays: [5, 1, 1, 3],
      time_from: '18:00',
      time_to: '24:00',
      price_per_hour: 150_000,
    });
    expect(general.statusCode).toBe(201);
    expect(general.json()).toMatchObject({
      hall_id: null,
      name: 'Вечер',
      weekdays: [1, 3, 5], // deduped and sorted
      time_from: '18:00',
      time_to: '24:00',
      price_per_hour: 150_000,
      priority: 0,
    });

    const specific = await call(t, 'POST', apiPaths.priceRules(t.business.id), {
      hall_id: otherHall.id,
      weekdays: [6, 7],
      time_from: '10:00',
      time_to: '14:00',
      price_per_hour: 90_000,
      priority: 5,
    });
    expect(specific.statusCode).toBe(201);

    const all = await call(t, 'GET', apiPaths.priceRules(t.business.id));
    expect(all.json().items.map((r: { id: string }) => r.id)).toEqual([
      general.json().id,
      specific.json().id,
    ]);
    const forFirst = await call(t, 'GET', `${apiPaths.priceRules(t.business.id)}?hall_id=${t.hall.id}`);
    expect(forFirst.json().items.map((r: { id: string }) => r.id)).toEqual([general.json().id]);
    const forOther = await call(t, 'GET', `${apiPaths.priceRules(t.business.id)}?hall_id=${otherHall.id}`);
    expect(forOther.json().items).toHaveLength(2);

    const patched = await call(t, 'PATCH', apiPaths.priceRule(t.business.id, general.json().id), {
      time_from: '17:00',
      price_per_hour: 160_000,
      hall_id: t.hall.id,
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      time_from: '17:00',
      time_to: '24:00',
      price_per_hour: 160_000,
      hall_id: t.hall.id,
    });

    const noop = await call(t, 'PATCH', apiPaths.priceRule(t.business.id, general.json().id), {});
    expect(noop.json()).toEqual(patched.json());

    const del = await call(t, 'DELETE', apiPaths.priceRule(t.business.id, general.json().id));
    expect(del.statusCode).toBe(204);
    const again = await call(t, 'DELETE', apiPaths.priceRule(t.business.id, general.json().id));
    expect(again.statusCode).toBe(404);
  });

  it.each([
    ['equal times (empty interval)', { time_from: '12:00', time_to: '12:00' }],
    ['bad weekday', { weekdays: [0] }],
    ['empty weekdays', { weekdays: [] }],
    ['24:00 as start', { time_from: '24:00', time_to: '24:00' }],
    ['negative price', { price_per_hour: -1 }],
    ['fractional kopecks', { price_per_hour: 10.5 }],
    ['bad time format', { time_from: '9:00' }],
  ])('rejects %s with 400 VALIDATION_ERROR', async (_name, override) => {
    const t = await tenant();
    const res = await call(t, 'POST', apiPaths.priceRules(t.business.id), {
      weekdays: [1],
      time_from: '10:00',
      time_to: '12:00',
      price_per_hour: 1000,
      ...override,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('PATCH re-validates the merged interval', async () => {
    const t = await tenant();
    const rule = await call(t, 'POST', apiPaths.priceRules(t.business.id), {
      weekdays: [1],
      time_from: '10:00',
      time_to: '12:00',
      price_per_hour: 1000,
    });
    const res = await call(t, 'PATCH', apiPaths.priceRule(t.business.id, rule.json().id), {
      time_from: '12:00',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    // time_from after time_to is a night tariff across midnight, not an error.
    const overnight = await call(t, 'PATCH', apiPaths.priceRule(t.business.id, rule.json().id), {
      time_from: '22:00',
    });
    expect(overnight.statusCode).toBe(200);
    expect(overnight.json()).toMatchObject({ time_from: '22:00', time_to: '12:00' });
  });

  it('a night tariff crosses midnight: Fri 22:00–02:00 prices Fri 22–24 and Sat 00–02', async () => {
    const t = await tenant();
    const night = await call(t, 'POST', apiPaths.priceRules(t.business.id), {
      weekdays: [5],
      time_from: '22:00',
      time_to: '02:00',
      price_per_hour: 50_000,
    });
    expect(night.statusCode, night.body).toBe(201);
    expect(night.json()).toMatchObject({ time_from: '22:00', time_to: '02:00' });
    const rules = (await call(t, 'GET', apiPaths.priceRules(t.business.id))).json().items;
    const price = (from: string, to: string) =>
      calculatePrice({
        timezone: 'Europe/Moscow',
        hall: { id: t.hall.id, base_price_per_hour: 100_000 },
        starts_at: from,
        ends_at: to,
        rules,
        discounts: [],
      });
    // 2030-01-11 is a Friday. 21:00 → 03:00 local: 1h base + 4h night + 1h base.
    const p = price('2030-01-11T18:00:00Z', '2030-01-12T00:00:00Z');
    expect(p.lines.map((l) => [l.minutes, l.price_per_hour])).toEqual([
      [60, 100_000],
      [120, 50_000],
      [120, 50_000],
      [60, 100_000],
    ]);
    expect(p.total).toBe(100_000 + 4 * 50_000 + 100_000);
    // Saturday 22:00 is not covered (the rule starts on Fridays only); Saturday 01:00 is (it began on Friday).
    expect(price('2030-01-12T19:00:00Z', '2030-01-12T20:00:00Z').total).toBe(100_000);
    expect(price('2030-01-11T22:00:00Z', '2030-01-11T23:00:00Z').total).toBe(50_000);
    // Sunday wraps to Monday.
    const sunday = await call(t, 'POST', apiPaths.priceRules(t.business.id), {
      weekdays: [7],
      time_from: '23:00',
      time_to: '01:00',
      price_per_hour: 10_000,
    });
    expect(sunday.statusCode).toBe(201);
    const all = (await call(t, 'GET', apiPaths.priceRules(t.business.id))).json().items;
    const monday = calculatePrice({
      timezone: 'Europe/Moscow',
      hall: { id: t.hall.id, base_price_per_hour: 100_000 },
      starts_at: '2030-01-13T21:00:00Z', // Mon 00:00 local
      ends_at: '2030-01-13T22:00:00Z',
      rules: all,
      discounts: [],
    });
    expect(monday.total).toBe(10_000);
  });
});

describe('tenant isolation', () => {
  it('foreign rules, discounts, promos and halls are 404', async () => {
    const a = await tenant();
    const b = await tenant();
    const rule = await call(a, 'POST', apiPaths.priceRules(a.business.id), {
      weekdays: [1],
      time_from: '10:00',
      time_to: '12:00',
      price_per_hour: 1000,
    });
    const disc = await call(a, 'POST', apiPaths.durationDiscounts(a.business.id), {
      min_duration_min: 120,
      percent: 10,
    });
    const promo = await call(a, 'POST', apiPaths.promoCodes(a.business.id), { code: 'AONLY', percent: 10 });
    for (const r of [rule, disc, promo]) expect(r.statusCode).toBe(201);

    // B uses A's ids under its own business
    const probes = [
      call(b, 'PATCH', apiPaths.priceRule(b.business.id, rule.json().id), { price_per_hour: 1 }),
      call(b, 'DELETE', apiPaths.priceRule(b.business.id, rule.json().id)),
      call(b, 'PATCH', apiPaths.durationDiscount(b.business.id, disc.json().id), { percent: 99 }),
      call(b, 'DELETE', apiPaths.durationDiscount(b.business.id, disc.json().id)),
      call(b, 'PATCH', apiPaths.promoCode(b.business.id, promo.json().id), { percent: 99 }),
      call(b, 'DELETE', apiPaths.promoCode(b.business.id, promo.json().id)),
      // B referencing A's hall
      call(b, 'POST', apiPaths.priceRules(b.business.id), {
        hall_id: a.hall.id,
        weekdays: [1],
        time_from: '10:00',
        time_to: '12:00',
        price_per_hour: 1,
      }),
      call(b, 'POST', apiPaths.durationDiscounts(b.business.id), {
        hall_id: a.hall.id,
        min_duration_min: 60,
        percent: 5,
      }),
      call(b, 'POST', apiPaths.adminQuote(b.business.id), {
        hall_id: a.hall.id,
        starts_at: '2030-01-07T10:00:00Z',
        ends_at: '2030-01-07T11:00:00Z',
      }),
      // B going through A's business id
      call(b, 'GET', apiPaths.priceRules(a.business.id)),
      call(b, 'GET', apiPaths.promoCodes(a.business.id)),
      call(b, 'POST', apiPaths.adminQuote(a.business.id), {
        hall_id: a.hall.id,
        starts_at: '2030-01-07T10:00:00Z',
        ends_at: '2030-01-07T11:00:00Z',
      }),
    ];
    for (const res of await Promise.all(probes)) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    }
    // A's data is intact and B sees nothing
    expect((await call(a, 'GET', apiPaths.priceRules(a.business.id))).json().items[0].price_per_hour).toBe(
      1000,
    );
    expect((await call(b, 'GET', apiPaths.priceRules(b.business.id))).json().items).toEqual([]);
    expect((await call(b, 'GET', apiPaths.durationDiscounts(b.business.id))).json().items).toEqual([]);
    expect((await call(b, 'GET', apiPaths.promoCodes(b.business.id))).json().items).toEqual([]);
  });

  it('pricing endpoints require auth', async () => {
    const a = await tenant();
    const res = await ctx.app.inject({ method: 'GET', url: apiPaths.priceRules(a.business.id) });
    expect(res.statusCode).toBe(401);
  });

  it('a rule of another tenant never influences the price', async () => {
    const a = await tenant();
    const b = await tenant();
    await call(b, 'POST', apiPaths.priceRules(b.business.id), {
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      time_from: '00:00',
      time_to: '24:00',
      price_per_hour: 1,
      priority: 1000,
    });
    const q = await call(a, 'POST', apiPaths.adminQuote(a.business.id), {
      hall_id: a.hall.id,
      starts_at: '2030-01-07T10:00:00Z',
      ends_at: '2030-01-07T11:00:00Z',
    });
    expect(q.json().total).toBe(100_000);
  });
});

describe('duration discounts CRUD', () => {
  it('creates, lists, patches, deletes and validates', async () => {
    const t = await tenant();
    const created = await call(t, 'POST', apiPaths.durationDiscounts(t.business.id), {
      min_duration_min: 180,
      percent: 10,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ hall_id: null, min_duration_min: 180, percent: 10 });
    const hallOnly = await call(t, 'POST', apiPaths.durationDiscounts(t.business.id), {
      hall_id: t.hall.id,
      min_duration_min: 60,
      percent: 5,
    });
    expect(hallOnly.statusCode).toBe(201);

    const list = await call(t, 'GET', apiPaths.durationDiscounts(t.business.id));
    expect(list.json().items.map((d: { id: string }) => d.id)).toEqual([
      created.json().id,
      hallOnly.json().id,
    ]);

    const patched = await call(t, 'PATCH', apiPaths.durationDiscount(t.business.id, created.json().id), {
      percent: 15,
      hall_id: t.hall.id,
    });
    expect(patched.json()).toMatchObject({ percent: 15, min_duration_min: 180, hall_id: t.hall.id });

    for (const bad of [{ percent: 0 }, { percent: 101 }, { min_duration_min: 0 }, { percent: 1.5 }]) {
      const res = await call(t, 'POST', apiPaths.durationDiscounts(t.business.id), {
        min_duration_min: 60,
        percent: 5,
        ...bad,
      });
      expect(res.statusCode).toBe(400);
    }
    expect(
      (await call(t, 'PATCH', apiPaths.durationDiscount(t.business.id, MISSING), { percent: 5 })).statusCode,
    ).toBe(404);
    expect(
      (await call(t, 'DELETE', apiPaths.durationDiscount(t.business.id, created.json().id))).statusCode,
    ).toBe(204);
    expect((await call(t, 'GET', apiPaths.durationDiscounts(t.business.id))).json().items).toHaveLength(1);
  });
});

describe('promo codes CRUD', () => {
  it('creates percent and amount promos; rejects both/neither; duplicate codes case-insensitively', async () => {
    const t = await tenant();
    const p = await call(t, 'POST', apiPaths.promoCodes(t.business.id), {
      code: 'Spring_25',
      percent: 25,
      valid_from: '2030-01-01T00:00:00+03:00',
      valid_to: '2030-02-01T00:00:00Z',
      max_uses: 10,
    });
    expect(p.statusCode).toBe(201);
    expect(p.json()).toMatchObject({
      code: 'Spring_25',
      percent: 25,
      amount: null,
      valid_from: '2029-12-31T21:00:00.000Z',
      valid_to: '2030-02-01T00:00:00.000Z',
      max_uses: 10,
      used_count: 0,
      is_active: true,
    });
    const fixed = await call(t, 'POST', apiPaths.promoCodes(t.business.id), {
      code: 'MINUS500',
      amount: 50_000,
    });
    expect(fixed.statusCode).toBe(201);

    const dup = await call(t, 'POST', apiPaths.promoCodes(t.business.id), { code: 'spring_25', percent: 5 });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('CONFLICT');

    for (const bad of [
      { code: 'X1', percent: 5, amount: 100 },
      { code: 'X2' },
      { code: 'X', percent: 5 }, // too short
      { code: 'пром', percent: 5 },
      { code: 'X3', percent: 0 },
      { code: 'X4', amount: 0 },
      { code: 'X5', percent: 5, valid_from: '2030-02-01T00:00:00Z', valid_to: '2030-01-01T00:00:00Z' },
    ]) {
      const res = await call(t, 'POST', apiPaths.promoCodes(t.business.id), bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }

    const list = await call(t, 'GET', apiPaths.promoCodes(t.business.id));
    expect(list.json().items).toHaveLength(2);
  });

  it('PATCH switches kind, re-validates the merge, keeps unique codes and used_count', async () => {
    const t = await tenant();
    const a = await call(t, 'POST', apiPaths.promoCodes(t.business.id), { code: 'AAA', percent: 10 });
    await call(t, 'POST', apiPaths.promoCodes(t.business.id), { code: 'BBB', percent: 10 });
    const id = a.json().id as string;

    const toAmount = await call(t, 'PATCH', apiPaths.promoCode(t.business.id, id), { amount: 30_000 });
    expect(toAmount.statusCode).toBe(200);
    expect(toAmount.json()).toMatchObject({ percent: null, amount: 30_000 });

    const both = await call(t, 'PATCH', apiPaths.promoCode(t.business.id, id), {
      amount: null,
      percent: null,
    });
    expect(both.statusCode).toBe(400);

    const rename = await call(t, 'PATCH', apiPaths.promoCode(t.business.id, id), { code: 'bbb' });
    expect(rename.statusCode).toBe(409);

    const window = await call(t, 'PATCH', apiPaths.promoCode(t.business.id, id), {
      valid_from: '2030-05-01T00:00:00Z',
    });
    expect(window.statusCode).toBe(200);
    const badWindow = await call(t, 'PATCH', apiPaths.promoCode(t.business.id, id), {
      valid_to: '2030-04-01T00:00:00Z',
    });
    expect(badWindow.statusCode).toBe(400);

    await ctx.db.updateTable('promo_codes').set({ used_count: 3 }).where('id', '=', id).execute();
    const lowLimit = await call(t, 'PATCH', apiPaths.promoCode(t.business.id, id), { max_uses: 2 });
    expect(lowLimit.statusCode).toBe(400);
    const okLimit = await call(t, 'PATCH', apiPaths.promoCode(t.business.id, id), {
      max_uses: 3,
      is_active: false,
    });
    expect(okLimit.json()).toMatchObject({ max_uses: 3, used_count: 3, is_active: false });

    expect((await call(t, 'DELETE', apiPaths.promoCode(t.business.id, id))).statusCode).toBe(204);
    expect(
      (await call(t, 'PATCH', apiPaths.promoCode(t.business.id, id), { is_active: true })).statusCode,
    ).toBe(404);
  });
});

describe('quote', () => {
  /** Mon 2030-01-07: day 09–17 @1000₽, evening 17–23 @1500₽ (MSK). */
  async function pricedTenant() {
    const t = await tenant();
    const mk = (body: object) => call(t, 'POST', apiPaths.priceRules(t.business.id), body);
    const day = await mk({
      name: 'День',
      weekdays: [1, 2, 3, 4, 5],
      time_from: '09:00',
      time_to: '17:00',
      price_per_hour: 100_000,
    });
    const evening = await mk({
      name: 'Вечер',
      weekdays: [1, 2, 3, 4, 5],
      time_from: '17:00',
      time_to: '23:00',
      price_per_hour: 150_000,
    });
    return { ...t, day: day.json().id as string, evening: evening.json().id as string };
  }

  const body = (hallId: string, extra: object = {}) => ({
    hall_id: hallId,
    starts_at: '2030-01-07T15:00:00+03:00',
    ends_at: '2030-01-07T19:00:00+03:00',
    ...extra,
  });

  it('prices a booking crossing two tariff intervals', async () => {
    const t = await pricedTenant();
    const res = await call(t, 'POST', apiPaths.adminQuote(t.business.id), body(t.hall.id));
    expect(res.statusCode).toBe(200);
    const q = res.json() as QuoteResponse;
    expect(q).toMatchObject({
      hall_id: t.hall.id,
      starts_at: '2030-01-07T12:00:00.000Z',
      ends_at: '2030-01-07T16:00:00.000Z',
      duration_min: 240,
      total: 500_000,
      promo_error: null,
    });
    expect(q.breakdown.lines.map((l) => [l.rule_id, l.rule_name, l.minutes, l.amount])).toEqual([
      [t.day, 'День', 120, 200_000],
      [t.evening, 'Вечер', 120, 300_000],
    ]);
  });

  it('hall-specific rule overrides general; base price outside rules; weekend', async () => {
    const t = await pricedTenant();
    const special = await call(t, 'POST', apiPaths.priceRules(t.business.id), {
      hall_id: t.hall.id,
      weekdays: [1],
      time_from: '18:00',
      time_to: '19:00',
      price_per_hour: 50_000,
      priority: -10,
    });
    const q = (
      await call(t, 'POST', apiPaths.adminQuote(t.business.id), body(t.hall.id))
    ).json() as QuoteResponse;
    expect(q.breakdown.lines.map((l) => [l.rule_id, l.minutes])).toEqual([
      [t.day, 120],
      [t.evening, 60],
      [special.json().id, 60],
    ]);
    expect(q.total).toBe(200_000 + 150_000 + 50_000);

    const sat = (
      await call(t, 'POST', apiPaths.adminQuote(t.business.id), {
        hall_id: t.hall.id,
        starts_at: '2030-01-12T15:00:00+03:00',
        ends_at: '2030-01-12T19:00:00+03:00',
      })
    ).json() as QuoteResponse;
    expect(sat.breakdown.lines).toHaveLength(1);
    expect(sat.breakdown.lines[0]!.rule_id).toBeNull();
    expect(sat.total).toBe(400_000);
  });

  it('applies the best duration discount and a promo code (case-insensitive)', async () => {
    const t = await pricedTenant();
    await call(t, 'POST', apiPaths.durationDiscounts(t.business.id), { min_duration_min: 180, percent: 10 });
    await call(t, 'POST', apiPaths.durationDiscounts(t.business.id), { min_duration_min: 240, percent: 20 });
    await call(t, 'POST', apiPaths.durationDiscounts(t.business.id), { min_duration_min: 300, percent: 50 });
    await call(t, 'POST', apiPaths.promoCodes(t.business.id), { code: 'HELLO', amount: 50_000 });
    const q = (
      await call(t, 'POST', apiPaths.adminQuote(t.business.id), body(t.hall.id, { promo_code: ' hello ' }))
    ).json() as QuoteResponse;
    expect(q.breakdown.subtotal).toBe(500_000);
    expect(q.breakdown.duration_discount).toMatchObject({ percent: 20, amount: 100_000 });
    expect(q.breakdown.promo).toMatchObject({ code: 'HELLO', percent: null, amount: 50_000 });
    expect(q.total).toBe(350_000);
    expect(q.promo_error).toBeNull();
    expect(q.promo_error_reason).toBeNull();
  });

  it('invalid promo (unknown / inactive / expired / not yet valid / exhausted) → promo_error, price without promo', async () => {
    const t = await pricedTenant();
    const mk = (b: object) => call(t, 'POST', apiPaths.promoCodes(t.business.id), b);
    await mk({ code: 'OFF', percent: 10, is_active: false });
    await mk({ code: 'OLD', percent: 10, valid_to: fromNow(-1) });
    await mk({ code: 'SOON', percent: 10, valid_from: fromNow(1) });
    const used = await mk({ code: 'USED', percent: 10, max_uses: 1 });
    await ctx.db.updateTable('promo_codes').set({ used_count: 1 }).where('id', '=', used.json().id).execute();
    // Each problem has its own message and a stable machine reason.
    const expected = {
      NOPE: ['not_found', 'Промокод не найден'],
      OFF: ['inactive', 'Промокод отключён'],
      OLD: ['expired', 'Срок действия промокода истёк'],
      SOON: ['not_yet_valid', 'Промокод ещё не действует'],
      USED: ['exhausted', 'Лимит использований промокода исчерпан'],
    } as const;
    for (const [code, [reason, message]] of Object.entries(expected)) {
      const q = (
        await call(t, 'POST', apiPaths.adminQuote(t.business.id), body(t.hall.id, { promo_code: code }))
      ).json();
      expect([q.promo_error_reason, q.promo_error], code).toEqual([reason, message]);
      expect(q.breakdown.promo).toBeNull();
      expect(q.total).toBe(500_000);
    }
    // the app clock decides validity: SOON becomes valid the day after tomorrow
    ctx.clock.current = new Date(fromNow(2));
    const soon = (
      await call(t, 'POST', apiPaths.adminQuote(t.business.id), body(t.hall.id, { promo_code: 'SOON' }))
    ).json();
    expect(soon.promo_error).toBeNull();
    expect(soon.total).toBe(450_000);
  });

  it('crossing midnight in the business timezone', async () => {
    const t = await tenant({ timezone: 'Asia/Yekaterinburg' });
    await call(t, 'POST', apiPaths.priceRules(t.business.id), {
      weekdays: [1],
      time_from: '22:00',
      time_to: '24:00',
      price_per_hour: 200_000,
    });
    await call(t, 'POST', apiPaths.priceRules(t.business.id), {
      weekdays: [2],
      time_from: '00:00',
      time_to: '06:00',
      price_per_hour: 50_000,
    });
    const q = (
      await call(t, 'POST', apiPaths.adminQuote(t.business.id), {
        hall_id: t.hall.id,
        starts_at: '2030-01-07T23:00:00+05:00',
        ends_at: '2030-01-08T02:00:00+05:00',
      })
    ).json() as QuoteResponse;
    expect(q.breakdown.lines.map((l) => [l.starts_at, l.ends_at, l.amount])).toEqual([
      ['2030-01-07T18:00:00.000Z', '2030-01-07T19:00:00.000Z', 200_000],
      ['2030-01-07T19:00:00.000Z', '2030-01-07T21:00:00.000Z', 100_000],
    ]);
    expect(q.total).toBe(300_000);
  });

  it('input errors: 400 for reversed/unaligned times, 422 for too long, 404 for unknown hall', async () => {
    const t = await tenant();
    const q = (b: object) => call(t, 'POST', apiPaths.adminQuote(t.business.id), b);
    const reversed = await q({
      hall_id: t.hall.id,
      starts_at: '2030-01-07T12:00:00Z',
      ends_at: '2030-01-07T11:00:00Z',
    });
    expect([reversed.statusCode, reversed.json().error.code]).toEqual([400, 'VALIDATION_ERROR']);
    const seconds = await q({
      hall_id: t.hall.id,
      starts_at: '2030-01-07T11:00:30Z',
      ends_at: '2030-01-07T12:00:00Z',
    });
    expect(seconds.statusCode).toBe(400);
    const notIso = await q({ hall_id: t.hall.id, starts_at: 'tomorrow', ends_at: '2030-01-07T12:00:00Z' });
    expect(notIso.statusCode).toBe(400);
    const long = await q({
      hall_id: t.hall.id,
      starts_at: '2030-01-01T00:00:00Z',
      ends_at: '2030-01-09T00:00:00Z',
    });
    expect([long.statusCode, long.json().error.code]).toEqual([422, 'INVALID_DURATION']);
    const unknown = await q({
      hall_id: MISSING,
      starts_at: '2030-01-07T11:00:00Z',
      ends_at: '2030-01-07T12:00:00Z',
    });
    expect([unknown.statusCode, unknown.json().error.code]).toEqual([404, 'NOT_FOUND']);
  });

  it('public quote: no auth, by slug, active halls only; admin quote allows inactive halls', async () => {
    const t = await pricedTenant();
    const pub = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicQuote(t.business.slug),
      payload: body(t.hall.id),
    });
    expect(pub.statusCode).toBe(200);
    const admin = await call(t, 'POST', apiPaths.adminQuote(t.business.id), body(t.hall.id));
    expect(pub.json()).toEqual(admin.json());

    const inactive = await createHall(ctx.db, t.business, t.location, { is_active: false });
    const pubInactive = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicQuote(t.business.slug),
      payload: body(inactive.id),
    });
    expect(pubInactive.statusCode).toBe(404);
    expect((await call(t, 'POST', apiPaths.adminQuote(t.business.id), body(inactive.id))).statusCode).toBe(
      200,
    );

    const other = await tenant();
    const crossSlug = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicQuote(other.business.slug),
      payload: body(t.hall.id),
    });
    expect(crossSlug.statusCode).toBe(404);
    const noSlug = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicQuote('no-such-business'),
      payload: body(t.hall.id),
    });
    expect(noSlug.statusCode).toBe(404);
  });

  it('public quotes are rate-limited per address; quotes probing promo codes have a much smaller budget', async () => {
    const { PUBLIC_PROMO_QUOTE_MAX } = await import('../src/modules/pricing/routes');
    const t = await pricedTenant();
    const from = { remoteAddress: '198.51.100.77' };
    const quote = (extra: object = {}) =>
      ctx.app.inject({
        method: 'POST',
        url: apiPaths.publicQuote(t.business.slug),
        payload: body(t.hall.id, extra),
        ...from,
      });
    const probes: number[] = [];
    for (let i = 0; i <= PUBLIC_PROMO_QUOTE_MAX; i += 1)
      probes.push((await quote({ promo_code: `GUESS${i}` })).statusCode);
    expect(probes.slice(0, PUBLIC_PROMO_QUOTE_MAX).every((c) => c === 200)).toBe(true);
    const blocked = await quote({ promo_code: 'P10' });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // Plain price previews from the same visitor still work.
    expect((await quote()).statusCode).toBe(200);
  });

  it('matches the shared engine and the price stored on the booking', async () => {
    const t = await pricedTenant();
    await call(t, 'POST', apiPaths.durationDiscounts(t.business.id), { min_duration_min: 240, percent: 10 });
    await call(t, 'POST', apiPaths.promoCodes(t.business.id), { code: 'TEN', percent: 10, max_uses: 5 });
    const q = (
      await call(t, 'POST', apiPaths.adminQuote(t.business.id), body(t.hall.id, { promo_code: 'TEN' }))
    ).json() as QuoteResponse;
    expect(q.total).toBe(405_000); // 500000 − 10% − 10%

    const rules = (await call(t, 'GET', apiPaths.priceRules(t.business.id))).json().items;
    const discounts = (await call(t, 'GET', apiPaths.durationDiscounts(t.business.id))).json().items;
    const promo = (await call(t, 'GET', apiPaths.promoCodes(t.business.id))).json().items[0];
    expect(
      calculatePrice({
        timezone: t.business.timezone,
        hall: { id: t.hall.id, base_price_per_hour: t.hall.base_price_per_hour },
        starts_at: q.starts_at,
        ends_at: q.ends_at,
        rules,
        discounts,
        promo,
      }),
    ).toEqual(q.breakdown);

    const booking = await call(t, 'POST', apiPaths.bookings(t.business.id), {
      ...body(t.hall.id, { promo_code: 'TEN' }),
      client_name: 'Клиент',
      client_phone: '+79990001122',
    });
    expect(booking.statusCode).toBe(201);
    expect(booking.json().total_price).toBe(q.total);
    expect(booking.json().price_breakdown).toEqual(q.breakdown);
  });
});
