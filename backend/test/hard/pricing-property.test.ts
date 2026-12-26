/**
 * Pricing property tests: random tariff grids and random bookings, priced by
 *   (a) the shared engine directly (thousands of cases) and
 *   (b) the real API — the price stored on the booking and the quote endpoints —
 * against an independent brute-force reference that walks the booking minute by minute in the business time zone.
 *
 * Reference semantics (SPEC): a minute is priced by the winning rule covering its local wall-clock time on its local
 * weekday (hall-specific > general, then higher priority, then lower id) or the hall base price; consecutive minutes
 * of the same local day with the same winner form one line, line amount = round_half_up(rate × minutes / 60);
 * then the best duration discount (max percent, then hall-specific, then lower id) on the subtotal, then the promo
 * on the remainder (percent rounded half-up, or a fixed amount capped at the remainder).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import {
  apiPaths,
  calculatePrice,
  type PricingDurationDiscount,
  type PricingPromo,
  type PricingRule,
} from '@hb/shared';
import type { TestContext } from '../helpers';
import { createHardContext, createWorld, errCode, NOW, prng, type World } from './hard-helpers';

interface RefResult {
  lines: { minutes: number; rate: number; amount: number; rule_id: string | null }[];
  subtotal: number;
  discount: number;
  promo: number;
  total: number;
}

const half = (n: number, d: number) => Math.floor((2 * n + d) / (2 * d));
const toMin = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

function reference(
  tz: string,
  hall: { id: string; base: number },
  rules: PricingRule[],
  discounts: PricingDurationDiscount[],
  promo: PricingPromo | null,
  startMs: number,
  endMs: number,
): RefResult {
  const lines: RefResult['lines'] = [];
  let lastKey = '';
  for (let m = startMs; m < endMs; m += 60_000) {
    const dt = DateTime.fromMillis(m, { zone: tz });
    const mod = dt.hour * 60 + dt.minute;
    let win: PricingRule | null = null;
    for (const r of rules) {
      if (r.hall_id !== null && r.hall_id !== hall.id) continue;
      if (!r.weekdays.includes(dt.weekday)) continue;
      if (!(toMin(r.time_from) <= mod && mod < toMin(r.time_to))) continue;
      if (
        win === null ||
        (r.hall_id ? 1 : 0) > (win.hall_id ? 1 : 0) ||
        ((r.hall_id ? 1 : 0) === (win.hall_id ? 1 : 0) &&
          (r.priority > win.priority || (r.priority === win.priority && r.id < win.id)))
      )
        win = r;
    }
    const rate = win ? win.price_per_hour : hall.base;
    const key = `${dt.toISODate()}|${win?.id ?? '-'}|${rate}`;
    if (key === lastKey) lines.at(-1)!.minutes += 1;
    else lines.push({ minutes: 1, rate, amount: 0, rule_id: win?.id ?? null });
    lastKey = key;
  }
  for (const l of lines) l.amount = half(l.rate * l.minutes, 60);
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  const total = (endMs - startMs) / 60_000;
  let best: PricingDurationDiscount | null = null;
  for (const d of discounts) {
    if (d.hall_id !== null && d.hall_id !== hall.id) continue;
    if (d.min_duration_min > total) continue;
    if (
      best === null ||
      d.percent > best.percent ||
      (d.percent === best.percent &&
        ((d.hall_id ? 1 : 0) > (best.hall_id ? 1 : 0) ||
          ((d.hall_id ? 1 : 0) === (best.hall_id ? 1 : 0) && d.id < best.id)))
    )
      best = d;
  }
  const discount = best ? half(subtotal * best.percent, 100) : 0;
  let rest = subtotal - discount;
  let promoAmount = 0;
  if (promo) {
    promoAmount = Math.min(promo.percent != null ? half(rest * promo.percent, 100) : promo.amount!, rest);
    rest -= promoAmount;
  }
  return { lines, subtotal, discount, promo: promoAmount, total: rest };
}

type Rnd = ReturnType<typeof prng>;
const hmS = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

function randomRules(rnd: Rnd, hallIds: string[], idOf: (i: number) => string): PricingRule[] {
  const n = rnd.int(0, 9);
  return Array.from({ length: n }, (_, i) => {
    const from = rnd.int(0, 46) * 30;
    const to = rnd.int(from / 30 + 1, 48) * 30;
    const weekdays = [1, 2, 3, 4, 5, 6, 7].filter(() => rnd.bool(0.55));
    return {
      id: idOf(i),
      hall_id: rnd.bool(0.5) ? rnd.pick(hallIds) : null,
      name: `r${i}`,
      weekdays: weekdays.length ? weekdays : [rnd.int(1, 7)],
      time_from: hmS(from),
      time_to: hmS(to),
      price_per_hour: rnd.int(1, 600_000),
      priority: rnd.int(0, 2),
    };
  });
}
function randomDiscounts(
  rnd: Rnd,
  hallIds: string[],
  idOf: (i: number) => string,
): PricingDurationDiscount[] {
  return Array.from({ length: rnd.int(0, 4) }, (_, i) => ({
    id: idOf(i),
    hall_id: rnd.bool(0.4) ? rnd.pick(hallIds) : null,
    min_duration_min: rnd.int(1, 20) * 30,
    percent: rnd.int(1, 60),
  }));
}
function randomPromo(rnd: Rnd): PricingPromo | null {
  if (rnd.bool(0.6)) return null;
  return rnd.bool(0.5)
    ? { id: 'p', code: 'P', percent: rnd.int(1, 100), amount: null }
    : { id: 'p', code: 'P', percent: null, amount: rnd.int(1, 2_000_000) };
}

const ZONES = ['Europe/Moscow', 'Asia/Yekaterinburg', 'Europe/Berlin', 'America/New_York'] as const;
/** Dates incl. DST transitions of the DST zones (2030: EU 31 Mar / 27 Oct, US 10 Mar / 3 Nov). */
const DATES = [
  '2030-01-08',
  '2030-02-28',
  '2030-03-10',
  '2030-03-30',
  '2030-03-31',
  '2030-06-15',
  '2030-10-27',
  '2030-11-03',
  '2030-12-31',
];

describe('regression: rule boundary inside the repeated hour of a DST fall-back', () => {
  it('both occurrences of the wall-clock window are priced by the rule (America/New_York, 2030-11-03)', () => {
    // 01:00–02:00 local happens twice (EDT, then EST). A rule 01:30–02:00 covers 30 min of each occurrence.
    const rule: PricingRule = {
      id: 'r',
      hall_id: null,
      name: null,
      weekdays: [7],
      time_from: '01:30',
      time_to: '02:00',
      price_per_hour: 60_000,
      priority: 0,
    };
    const r = calculatePrice({
      timezone: 'America/New_York',
      hall: { id: 'h', base_price_per_hour: 6_000 },
      starts_at: '2030-11-03T04:00:00Z', // 00:00 EDT
      ends_at: '2030-11-03T09:00:00Z', // 04:00 EST
      rules: [rule],
      discounts: [],
    });
    expect(r.lines.map((l) => [l.starts_at, l.minutes, l.rule_id])).toEqual([
      ['2030-11-03T04:00:00.000Z', 90, null], // 00:00–01:30 EDT
      ['2030-11-03T05:30:00.000Z', 30, 'r'], // 01:30–02:00 EDT
      ['2030-11-03T06:00:00.000Z', 30, null], // 01:00–01:30 EST
      ['2030-11-03T06:30:00.000Z', 30, 'r'], // 01:30–02:00 EST
      ['2030-11-03T07:00:00.000Z', 120, null],
    ]);
  });
});

const PURE_CASES = Number(process.env.PRICING_CASES ?? 4000);
describe(`pricing engine vs brute-force reference (pure, ${PURE_CASES} random cases)`, () => {
  it(
    'matches line by line, subtotal, discount, promo and total',
    () => {
      // PRICING_SEED / PRICING_CASES env vars widen the search; failures print the seed and case to reproduce.
      const seed = Number(process.env.PRICING_SEED ?? 424242);
      const rnd = prng(seed);
      const hallIds = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
      for (let c = 0; c < PURE_CASES; c += 1) {
        const tz = rnd.pick(ZONES);
        const rules = randomRules(
          rnd,
          hallIds,
          (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        );
        const discounts = randomDiscounts(
          rnd,
          hallIds,
          (i) => `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`,
        );
        const promo = randomPromo(rnd);
        const hall = { id: rnd.pick(hallIds), base: rnd.int(0, 400_000) };
        const day = DateTime.fromISO(rnd.pick(DATES), { zone: tz }).startOf('day');
        const startMs = day.toMillis() + rnd.int(0, 47) * 30 * 60_000;
        const endMs = startMs + rnd.int(1, 48) * 30 * 60_000; // up to 24h, often across midnight
        const got = calculatePrice({
          timezone: tz,
          hall: { id: hall.id, base_price_per_hour: hall.base },
          starts_at: new Date(startMs),
          ends_at: new Date(endMs),
          rules,
          discounts,
          promo,
        });
        const ref = reference(tz, hall, rules, discounts, promo, startMs, endMs);
        const ctxMsg = `seed ${seed} case ${c}: ${tz} ${new Date(startMs).toISOString()}..${new Date(endMs).toISOString()} rules=${JSON.stringify(rules)}`;
        expect(
          got.lines.map((l) => ({
            minutes: l.minutes,
            rate: l.price_per_hour,
            amount: l.amount,
            rule_id: l.rule_id,
          })),
          ctxMsg,
        ).toEqual(ref.lines);
        expect(got.subtotal, ctxMsg).toBe(ref.subtotal);
        expect(got.duration_discount?.amount ?? 0, ctxMsg).toBe(ref.discount);
        expect(got.promo?.amount ?? 0, ctxMsg).toBe(ref.promo);
        expect(got.total, ctxMsg).toBe(ref.total);
        // invariants
        expect(got.lines.reduce((s, l) => s + l.minutes, 0)).toBe((endMs - startMs) / 60_000);
        expect(got.total).toBeGreaterThanOrEqual(0);
      }
    },
    Math.max(20_000, PURE_CASES * 10),
  );
});

// ───────────── the same property through the real API (stored booking price + quotes) ─────────────

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createHardContext(10);
  ctx.clock.current = NOW;
});
afterAll(async () => {
  await ctx?.close();
});

async function setupTariffs(rnd: Rnd, tz: string) {
  const w = await createWorld(ctx, {
    halls: 2,
    timezone: tz,
    hours: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: '00:00', closes_at: '24:00' })),
    hall: { min_duration_min: 30, slot_step_min: 30 },
  });
  const hallIds = w.halls.map((h) => h.id);
  const bases: Record<string, number> = {};
  for (const id of hallIds) {
    bases[id] = rnd.int(0, 400_000);
    const r = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.hall(w.business.id, id),
      headers: w.owner.headers,
      payload: { base_price_per_hour: bases[id] },
    });
    expect(r.statusCode, r.body).toBe(200);
  }
  const rules: PricingRule[] = [];
  for (const r of randomRules(rnd, hallIds, () => '')) {
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.priceRules(w.business.id),
      headers: w.owner.headers,
      payload: {
        hall_id: r.hall_id,
        name: r.name,
        weekdays: r.weekdays,
        time_from: r.time_from,
        time_to: r.time_to,
        price_per_hour: r.price_per_hour,
        priority: r.priority,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    rules.push({ ...r, id: res.json().id });
  }
  const discounts: PricingDurationDiscount[] = [];
  for (const d of randomDiscounts(rnd, hallIds, () => '')) {
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.durationDiscounts(w.business.id),
      headers: w.owner.headers,
      payload: { hall_id: d.hall_id, min_duration_min: d.min_duration_min, percent: d.percent },
    });
    expect(res.statusCode, res.body).toBe(201);
    discounts.push({ ...d, id: res.json().id });
  }
  const promos: PricingPromo[] = [];
  for (const [i, p] of [
    randomPromo(rnd),
    randomPromo(rnd),
    { id: '', code: '', percent: 15, amount: null },
  ].entries()) {
    if (!p) continue;
    const code = `PROP${i}`;
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.promoCodes(w.business.id),
      headers: w.owner.headers,
      payload: { code, percent: p.percent, amount: p.amount },
    });
    expect(res.statusCode, res.body).toBe(201);
    promos.push({ ...p, id: res.json().id, code });
  }
  return { w, hallIds, bases, rules, discounts, promos };
}

describe('API prices vs reference (random tariffs per time zone, stored price and quotes)', () => {
  for (const [zi, tz] of ZONES.entries()) {
    it(`${tz}: 30 random bookings`, async () => {
      const seed = 9000 + zi;
      const rnd = prng(seed);
      const t = await setupTariffs(rnd, tz);
      const w: World = t.w;
      let checked = 0;
      for (let c = 0; c < 30; c += 1) {
        const hallId = rnd.pick(t.hallIds);
        const day = DateTime.fromISO(rnd.pick(DATES), { zone: tz }).startOf('day');
        const startMs = day.toMillis() + rnd.int(0, 47) * 30 * 60_000;
        const endMs = startMs + rnd.int(1, 40) * 30 * 60_000;
        const promo = t.promos.length && rnd.bool(0.4) ? rnd.pick(t.promos) : null;
        const ref = reference(
          tz,
          { id: hallId, base: t.bases[hallId]! },
          t.rules,
          t.discounts,
          promo,
          startMs,
          endMs,
        );
        const msg = `seed ${seed} case ${c} ${new Date(startMs).toISOString()}..${new Date(endMs).toISOString()} hall ${hallId}`;
        const body = {
          hall_id: hallId,
          starts_at: new Date(startMs).toISOString(),
          ends_at: new Date(endMs).toISOString(),
          ...(promo && { promo_code: promo.code.toLowerCase() }),
        };

        const quote = await ctx.app.inject({
          method: 'POST',
          url: apiPaths.adminQuote(w.business.id),
          headers: w.owner.headers,
          payload: body,
        });
        expect(quote.statusCode, `${msg}: ${quote.body}`).toBe(200);
        const pub = await ctx.app.inject({
          method: 'POST',
          url: apiPaths.publicQuote(w.business.slug),
          payload: body,
          // one simulated visitor per zone: stays inside the per-address public quote limit
          remoteAddress: `192.0.2.${zi + 1}`,
        });
        expect(pub.statusCode, `${msg}: ${pub.body}`).toBe(200);

        const res = await ctx.app.inject({
          method: 'POST',
          url: apiPaths.bookings(w.business.id),
          headers: w.owner.headers,
          payload: { ...body, client_name: 'Prop', client_phone: '+79990001122' },
        });
        expect(res.statusCode, `${msg}: ${res.body}`).toBe(201);
        const b = res.json();
        for (const priced of [
          b.price_breakdown,
          quote.json().breakdown ?? quote.json(),
          pub.json().breakdown ?? pub.json(),
        ]) {
          expect(priced.total, msg).toBe(ref.total);
          expect(priced.subtotal, msg).toBe(ref.subtotal);
          expect(priced.duration_discount?.amount ?? 0, msg).toBe(ref.discount);
          expect(priced.promo?.amount ?? 0, msg).toBe(ref.promo);
          expect(
            priced.lines.map(
              (l: { minutes: number; price_per_hour: number; amount: number; rule_id: string | null }) => ({
                minutes: l.minutes,
                rate: l.price_per_hour,
                amount: l.amount,
                rule_id: l.rule_id,
              }),
            ),
            msg,
          ).toEqual(ref.lines);
        }
        expect(b.total_price, msg).toBe(ref.total);
        checked += 1;
        // free the calendar for the next random booking
        const cn = await ctx.app.inject({
          method: 'POST',
          url: apiPaths.bookingCancel(w.business.id, b.id),
          headers: w.owner.headers,
          payload: {},
        });
        expect(cn.statusCode, errCode(cn)).toBe(200);
      }
      expect(checked).toBe(30);
    });
  }

  it('the stored price is frozen: changing tariffs later does not reprice existing bookings', async () => {
    const rnd = prng(77);
    const t = await setupTariffs(rnd, 'Europe/Moscow');
    const start = DateTime.fromISO('2030-02-05T10:00', { zone: 'Europe/Moscow' }).toMillis();
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.bookings(t.w.business.id),
      headers: t.w.owner.headers,
      payload: {
        hall_id: t.hallIds[0],
        starts_at: new Date(start).toISOString(),
        ends_at: new Date(start + 3 * 3600_000).toISOString(),
        client_name: 'X',
        client_phone: '+79990001122',
      },
    });
    expect(res.statusCode).toBe(201);
    const before = res.json();
    const r = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.priceRules(t.w.business.id),
      headers: t.w.owner.headers,
      payload: {
        hall_id: t.hallIds[0],
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        time_from: '00:00',
        time_to: '24:00',
        price_per_hour: 999_999,
        priority: 100,
      },
    });
    expect(r.statusCode).toBe(201);
    const after = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.booking(t.w.business.id, before.id),
      headers: t.w.owner.headers,
    });
    expect(after.json().total_price).toBe(before.total_price);
    expect(after.json().price_breakdown).toEqual(before.price_breakdown);
  });
});
