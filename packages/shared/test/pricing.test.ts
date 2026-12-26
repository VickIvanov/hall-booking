import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import {
  amountFor,
  bestDurationDiscount,
  calculatePrice,
  divRoundHalfUp,
  MAX_PRICED_MINUTES,
  rateAt,
  roundHalfUp,
  splitOvernightRules,
  type PriceInput,
  type PricingDurationDiscount,
  type PricingRule,
} from '../src/pricing';
import { PriceBreakdown } from '../src/schemas/pricing';

// ── fixtures ──────────────────────────────────────────────────────────────
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HALL = { id: id(1), base_price_per_hour: 100_000 };
const OTHER_HALL = id(2);
const MSK = 'Europe/Moscow';
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

let ruleSeq = 100;
function rule(
  p: Partial<PricingRule> & Pick<PricingRule, 'time_from' | 'time_to' | 'price_per_hour'>,
): PricingRule {
  ruleSeq += 1;
  return { id: id(ruleSeq), hall_id: null, name: null, weekdays: ALL_DAYS, priority: 0, ...p };
}

/** Local wall-clock → UTC ISO. */
const at = (local: string, zone = MSK) => DateTime.fromISO(local, { zone }).toUTC().toISO()!;

function price(p: Partial<PriceInput> & { from: string; to: string; zone?: string }) {
  const zone = p.zone ?? MSK;
  return calculatePrice({
    timezone: zone,
    hall: p.hall ?? HALL,
    starts_at: at(p.from, zone),
    ends_at: at(p.to, zone),
    rules: p.rules ?? [],
    discounts: p.discounts ?? [],
    promo: p.promo ?? null,
  });
}

// 2030-01-07 is a Monday.
const MON = '2030-01-07';
const TUE = '2030-01-08';
const SAT = '2030-01-12';
const SUN = '2030-01-13';

describe('rounding helpers', () => {
  it.each([
    [0, 0],
    [0.4999, 0],
    [0.5, 1],
    [1.5, 2],
    [2.49, 2],
  ])('roundHalfUp(%s) = %s', (v, r) => expect(roundHalfUp(v)).toBe(r));

  it.each([
    [1, 2, 1],
    [3, 2, 2],
    [5, 10, 1],
    [4, 10, 0],
    [149, 100, 1],
    [150, 100, 2],
    [0, 7, 0],
    [6_000_030, 60, 100_001],
  ])('divRoundHalfUp(%s, %s) = %s', (n, d, r) => expect(divRoundHalfUp(n, d)).toBe(r));

  it.each([
    // rate kopecks/h, minutes, expected kopecks
    [100_000, 60, 100_000],
    [100_000, 30, 50_000],
    [100_001, 30, 50_001], // 50000.5 → half up
    [100_001, 90, 150_002], // 150001.5 → 150002
    [90, 1, 2], // 1.5 → 2
    [89, 1, 1], // 1.483 → 1
    [100, 1, 2], // 1.667 → 2
    [0, 600, 0],
  ])('amountFor(%s, %s) = %s', (rate, minutes, expected) => expect(amountFor(rate, minutes)).toBe(expected));
});

describe('calculatePrice — table', () => {
  const day = rule({ name: 'День', time_from: '09:00', time_to: '17:00', price_per_hour: 100_000 });
  const evening = rule({ name: 'Вечер', time_from: '17:00', time_to: '23:00', price_per_hour: 150_000 });

  it('no rules → base price, a single line with rule_id null', () => {
    const r = price({ from: `${MON}T10:00`, to: `${MON}T12:00` });
    expect(r.lines).toEqual([
      {
        starts_at: '2030-01-07T07:00:00.000Z',
        ends_at: '2030-01-07T09:00:00.000Z',
        minutes: 120,
        price_per_hour: 100_000,
        amount: 200_000,
        rule_id: null,
        rule_name: null,
      },
    ]);
    expect(r).toMatchObject({
      currency: 'RUB',
      subtotal: 200_000,
      total: 200_000,
      duration_discount: null,
      promo: null,
    });
  });

  it('booking inside one rule uses the rule rate', () => {
    const r = price({ from: `${MON}T18:00`, to: `${MON}T19:30`, rules: [day, evening] });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({
      rule_id: evening.id,
      rule_name: 'Вечер',
      minutes: 90,
      amount: 225_000,
    });
    expect(r.total).toBe(225_000);
  });

  it('booking crossing two rule intervals is split at the boundary', () => {
    const r = price({ from: `${MON}T15:00`, to: `${MON}T19:00`, rules: [day, evening] });
    expect(r.lines.map((l) => [l.rule_id, l.minutes, l.amount])).toEqual([
      [day.id, 120, 200_000],
      [evening.id, 120, 300_000],
    ]);
    expect(r.lines[0]!.ends_at).toBe(r.lines[1]!.starts_at);
    expect(r.lines[0]!.ends_at).toBe('2030-01-07T14:00:00.000Z'); // 17:00 MSK
    expect(r.subtotal).toBe(500_000);
  });

  it('booking crossing several intervals with uncovered gaps falls back to base price there', () => {
    const morning = rule({ time_from: '08:00', time_to: '10:00', price_per_hour: 50_000 });
    const noon = rule({ time_from: '12:00', time_to: '13:00', price_per_hour: 200_000 });
    const r = price({
      hall: { id: HALL.id, base_price_per_hour: 80_000 },
      from: `${MON}T07:00`,
      to: `${MON}T14:00`,
      rules: [noon, morning],
    });
    expect(r.lines.map((l) => [l.rule_id, l.minutes, l.price_per_hour])).toEqual([
      [null, 60, 80_000],
      [morning.id, 120, 50_000],
      [null, 120, 80_000],
      [noon.id, 60, 200_000],
      [null, 60, 80_000],
    ]);
    expect(r.subtotal).toBe(80_000 + 100_000 + 160_000 + 200_000 + 80_000);
  });

  it('crossing midnight splits at local midnight and uses the next weekday rules', () => {
    const monNight = rule({ weekdays: [1], time_from: '22:00', time_to: '24:00', price_per_hour: 200_000 });
    const tueEarly = rule({ weekdays: [2], time_from: '00:00', time_to: '06:00', price_per_hour: 60_000 });
    const r = price({ from: `${MON}T23:00`, to: `${TUE}T02:00`, rules: [monNight, tueEarly] });
    expect(r.lines.map((l) => [l.rule_id, l.starts_at, l.ends_at, l.amount])).toEqual([
      [monNight.id, '2030-01-07T20:00:00.000Z', '2030-01-07T21:00:00.000Z', 200_000],
      [tueEarly.id, '2030-01-07T21:00:00.000Z', '2030-01-07T23:00:00.000Z', 120_000],
    ]);
    expect(r.total).toBe(320_000);
  });

  it('crossing midnight with the same base rate still yields one line per local day', () => {
    const r = price({ from: `${MON}T22:00`, to: `${TUE}T03:00` });
    expect(r.lines.map((l) => l.minutes)).toEqual([120, 180]);
    expect(r.subtotal).toBe(500_000);
  });

  it('multi-day booking: one segment group per local day', () => {
    const r = price({ from: `${MON}T12:00`, to: '2030-01-10T12:00', rules: [day] });
    expect(r.lines.reduce((s, l) => s + l.minutes, 0)).toBe(3 * 24 * 60);
    // each day: base 00–09, day 09–17, base 17–24 (first/last day clipped)
    expect(r.lines.map((l) => l.rule_id === day.id)).toEqual([
      true,
      false,
      false,
      true,
      false,
      false,
      true,
      false,
      false,
      true,
    ]);
  });

  it('weekday filter: weekend rule does not apply on Monday', () => {
    const weekend = rule({ weekdays: [6, 7], time_from: '00:00', time_to: '24:00', price_per_hour: 300_000 });
    expect(price({ from: `${MON}T10:00`, to: `${MON}T11:00`, rules: [weekend] }).total).toBe(100_000);
    expect(price({ from: `${SAT}T10:00`, to: `${SAT}T11:00`, rules: [weekend] }).total).toBe(300_000);
    expect(
      price({ from: `${SUN}T23:00`, to: '2030-01-14T01:00', rules: [weekend] }).lines.map((l) => l.amount),
    ).toEqual([300_000, 100_000]);
  });

  it('rule ending at 24:00 covers the last hour of the day', () => {
    const late = rule({ time_from: '23:00', time_to: '24:00', price_per_hour: 400_000 });
    const r = price({ from: `${MON}T23:30`, to: `${TUE}T00:30`, rules: [late] });
    expect(r.lines.map((l) => [l.rule_id, l.minutes, l.amount])).toEqual([
      [late.id, 30, 200_000],
      [null, 30, 50_000],
    ]);
  });

  it('hall-specific rule beats a general rule even with lower priority', () => {
    const general = rule({ time_from: '00:00', time_to: '24:00', price_per_hour: 300_000, priority: 100 });
    const specific = rule({
      hall_id: HALL.id,
      time_from: '10:00',
      time_to: '12:00',
      price_per_hour: 50_000,
      priority: -5,
    });
    const r = price({ from: `${MON}T09:00`, to: `${MON}T13:00`, rules: [general, specific] });
    expect(r.lines.map((l) => [l.rule_id, l.minutes])).toEqual([
      [general.id, 60],
      [specific.id, 120],
      [general.id, 60],
    ]);
  });

  it('among general rules the higher priority wins; equal priority → lower id', () => {
    const low = rule({ time_from: '00:00', time_to: '24:00', price_per_hour: 10_000, priority: 1 });
    const high = rule({ time_from: '10:00', time_to: '11:00', price_per_hour: 20_000, priority: 2 });
    const r = price({ from: `${MON}T10:00`, to: `${MON}T11:00`, rules: [low, high] });
    expect(r.lines[0]!.rule_id).toBe(high.id);

    const a = { ...rule({ time_from: '10:00', time_to: '11:00', price_per_hour: 1 }), id: id(9001) };
    const b = { ...rule({ time_from: '10:00', time_to: '11:00', price_per_hour: 2 }), id: id(9000) };
    for (const rules of [
      [a, b],
      [b, a],
    ]) {
      expect(price({ from: `${MON}T10:00`, to: `${MON}T11:00`, rules }).lines[0]!.rule_id).toBe(b.id);
    }
  });

  it('rules of another hall are ignored', () => {
    const foreign = rule({ hall_id: OTHER_HALL, time_from: '00:00', time_to: '24:00', price_per_hour: 1 });
    expect(
      price({ from: `${MON}T10:00`, to: `${MON}T11:00`, rules: [foreign] }).lines[0]!.rule_id,
    ).toBeNull();
  });

  it('a losing rule boundary inside the winning rule does not split the line', () => {
    const wide = rule({ hall_id: HALL.id, time_from: '08:00', time_to: '20:00', price_per_hour: 120_000 });
    const narrow = rule({ time_from: '12:00', time_to: '13:00', price_per_hour: 999_000, priority: 50 });
    const r = price({ from: `${MON}T10:00`, to: `${MON}T15:00`, rules: [narrow, wide] });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ rule_id: wide.id, minutes: 300, amount: 600_000 });
  });

  it('two different rules with the same rate stay separate lines (rule attribution is kept)', () => {
    const a = rule({ name: 'A', time_from: '10:00', time_to: '11:00', price_per_hour: 100_000 });
    const b = rule({ name: 'B', time_from: '11:00', time_to: '12:00', price_per_hour: 100_000 });
    expect(
      price({ from: `${MON}T10:00`, to: `${MON}T12:00`, rules: [a, b] }).lines.map((l) => l.rule_name),
    ).toEqual(['A', 'B']);
  });

  it('rounds each line half-up and sums the rounded amounts', () => {
    const odd = rule({ time_from: '10:00', time_to: '10:30', price_per_hour: 100_001 });
    const r = price({
      hall: { id: HALL.id, base_price_per_hour: 100_001 },
      from: `${MON}T10:00`,
      to: `${MON}T11:00`,
      rules: [odd],
    });
    // two lines of 50000.5 each → 50001 + 50001 (not 100001)
    expect(r.lines.map((l) => l.amount)).toEqual([50_001, 50_001]);
    expect(r.subtotal).toBe(100_002);
  });

  it('respects the business timezone', () => {
    const evening = rule({ time_from: '18:00', time_to: '24:00', price_per_hour: 500_000 });
    const input = (timezone: string) =>
      calculatePrice({
        timezone,
        hall: HALL,
        starts_at: '2030-01-07T14:00:00Z', // 17:00 MSK, 19:00 Yekaterinburg
        ends_at: '2030-01-07T15:00:00Z',
        rules: [evening],
        discounts: [],
      });
    expect(input('Europe/Moscow').total).toBe(100_000);
    expect(input('Asia/Yekaterinburg').total).toBe(500_000);
    // a 30-minute offset zone: 14:00Z = 19:30 IST
    expect(input('Asia/Kolkata').total).toBe(500_000);
  });

  it('accepts Date objects and offset ISO strings; output is UTC with Z', () => {
    const r = calculatePrice({
      timezone: MSK,
      hall: HALL,
      starts_at: new Date('2030-01-07T07:00:00Z'),
      ends_at: '2030-01-07T11:00:00+03:00',
      rules: [],
      discounts: [],
    });
    expect(r.lines[0]).toMatchObject({
      starts_at: '2030-01-07T07:00:00.000Z',
      ends_at: '2030-01-07T08:00:00.000Z',
      minutes: 60,
    });
  });

  describe('DST (Europe/Berlin)', () => {
    const BER = 'Europe/Berlin';
    it('spring forward day has 23 real hours; minutes are elapsed minutes', () => {
      const r = price({ zone: BER, from: '2030-03-31T00:00', to: '2030-04-01T00:00' });
      expect(r.lines).toHaveLength(1);
      expect(r.lines[0]!.minutes).toBe(23 * 60);
      expect(r.subtotal).toBe(23 * 100_000);
    });
    it('fall back day has 25 real hours', () => {
      const r = price({ zone: BER, from: '2030-10-27T00:00', to: '2030-10-28T00:00' });
      expect(r.lines[0]!.minutes).toBe(25 * 60);
    });
    it('a rule spanning the skipped hour is priced by real minutes', () => {
      const night = rule({ time_from: '01:00', time_to: '04:00', price_per_hour: 60_000 });
      const r = price({ zone: BER, from: '2030-03-31T00:00', to: '2030-03-31T05:00', rules: [night] });
      expect(r.lines.map((l) => [l.rule_id, l.minutes])).toEqual([
        [null, 60],
        [night.id, 120], // 01:00–04:00 wall clock = 2 real hours
        [null, 60],
      ]);
    });
    it('a rule entirely inside the skipped hour simply never applies', () => {
      const ghost = rule({ time_from: '02:15', time_to: '02:45', price_per_hour: 1 });
      const r = price({ zone: BER, from: '2030-03-31T01:00', to: '2030-03-31T04:00', rules: [ghost] });
      expect(r.lines.every((l) => l.rule_id === null)).toBe(true);
      expect(r.lines.reduce((s, l) => s + l.minutes, 0)).toBe(120);
    });
    it('a rule ending inside the skipped hour ends at the transition', () => {
      const early = rule({ time_from: '01:00', time_to: '02:30', price_per_hour: 60_000 });
      const r = price({ zone: BER, from: '2030-03-31T00:00', to: '2030-03-31T04:00', rules: [early] });
      expect(r.lines.map((l) => [l.rule_id, l.ends_at])).toEqual([
        [null, '2030-03-31T00:00:00.000Z'],
        [early.id, '2030-03-31T01:00:00.000Z'], // 03:00 CEST = the transition
        [null, '2030-03-31T02:00:00.000Z'],
      ]);
    });
    it('a zone whose day starts at 01:00 (gap at midnight, America/Santiago)', () => {
      // Santiago springs forward at 00:00 → 01:00 on 2030-09-08
      const r = price({ zone: 'America/Santiago', from: '2030-09-07T22:00', to: '2030-09-08T03:00' });
      expect(r.lines.map((l) => l.minutes)).toEqual([120, 120]);
    });
  });

  describe('duration discounts', () => {
    const d = (n: number, p: Partial<PricingDurationDiscount>): PricingDurationDiscount => ({
      id: id(500 + n),
      hall_id: null,
      min_duration_min: 120,
      percent: 10,
      ...p,
    });

    it('applies when duration ≥ min_duration_min (boundary inclusive)', () => {
      const disc = [d(1, { min_duration_min: 180, percent: 10 })];
      expect(
        price({ from: `${MON}T10:00`, to: `${MON}T12:59`, discounts: disc }).duration_discount,
      ).toBeNull();
      const r = price({ from: `${MON}T10:00`, to: `${MON}T13:00`, discounts: disc });
      expect(r.duration_discount).toEqual({
        id: disc[0]!.id,
        percent: 10,
        min_duration_min: 180,
        amount: 30_000,
      });
      expect(r.total).toBe(270_000);
    });

    it('picks the best percent among applicable ones, ignoring other halls', () => {
      const disc = [
        d(1, { min_duration_min: 60, percent: 5 }),
        d(2, { min_duration_min: 120, percent: 15 }),
        d(3, { min_duration_min: 600, percent: 50 }), // not reached
        d(4, { min_duration_min: 60, percent: 90, hall_id: OTHER_HALL }), // other hall
      ];
      expect(price({ from: `${MON}T10:00`, to: `${MON}T13:00`, discounts: disc }).duration_discount?.id).toBe(
        id(502),
      );
    });

    it('tie on percent → hall-specific, then lower id', () => {
      const general = d(1, { percent: 10 });
      const specific = d(9, { percent: 10, hall_id: HALL.id });
      expect(bestDurationDiscount([general, specific], HALL, 600)?.id).toBe(specific.id);
      expect(bestDurationDiscount([d(7, {}), d(3, {})], HALL, 600)?.id).toBe(id(503));
    });

    it('discount amount is rounded half-up', () => {
      // subtotal 150_005 (rate 100_003.33..? use 1 min at 9_000_300 → 150_005); 10% = 15000.5 → 15001
      const r = calculatePrice({
        timezone: MSK,
        hall: { id: HALL.id, base_price_per_hour: 9_000_300 },
        starts_at: '2030-01-07T07:00:00Z',
        ends_at: '2030-01-07T07:01:00Z',
        rules: [],
        discounts: [d(1, { min_duration_min: 1, percent: 10 })],
      });
      expect(r.subtotal).toBe(150_005);
      expect(r.duration_discount?.amount).toBe(15_001);
      expect(r.total).toBe(135_004);
    });
  });

  describe('promo codes', () => {
    const disc: PricingDurationDiscount[] = [
      { id: id(600), hall_id: null, min_duration_min: 60, percent: 10 },
    ];

    it('percent promo applies after the duration discount', () => {
      const r = price({
        from: `${MON}T10:00`,
        to: `${MON}T12:00`,
        discounts: disc,
        promo: { id: id(700), code: 'SPRING', percent: 25, amount: null },
      });
      // 200000 − 10% = 180000; 25% of 180000 = 45000
      expect(r.promo).toEqual({ id: id(700), code: 'SPRING', percent: 25, amount: 45_000 });
      expect(r.total).toBe(135_000);
    });

    it('fixed amount promo', () => {
      const r = price({
        from: `${MON}T10:00`,
        to: `${MON}T11:00`,
        promo: { id: id(701), code: 'FIX', percent: null, amount: 30_000 },
      });
      expect(r.promo).toEqual({
        id: id(701),
        code: 'FIX',
        percent: null,
        amount: 30_000,
        face_amount: 30_000,
      });
      expect(r.total).toBe(70_000);
    });

    it('fixed amount larger than the price is capped: total never negative', () => {
      const r = price({
        from: `${MON}T10:00`,
        to: `${MON}T11:00`,
        promo: { id: id(702), code: 'BIG', percent: null, amount: 10_000_000 },
      });
      expect(r.promo?.amount).toBe(100_000);
      // The face value is kept next to the capped amount (a later re-price of a longer slot re-applies it).
      expect(r.promo?.face_amount).toBe(10_000_000);
      expect(r.total).toBe(0);
    });

    it('100% duration discount leaves nothing for the promo', () => {
      const r = price({
        from: `${MON}T10:00`,
        to: `${MON}T11:00`,
        discounts: [{ id: id(601), hall_id: null, min_duration_min: 60, percent: 100 }],
        promo: { id: id(703), code: 'X', percent: 50, amount: null },
      });
      expect(r.duration_discount?.amount).toBe(100_000);
      expect(r.promo?.amount).toBe(0);
      expect(r.total).toBe(0);
    });

    it('percent promo rounding is half-up', () => {
      const r = calculatePrice({
        timezone: MSK,
        hall: { id: HALL.id, base_price_per_hour: 60 * 3 }, // 3 kopecks per minute
        starts_at: '2030-01-07T07:00:00Z',
        ends_at: '2030-01-07T07:05:00Z', // 15 kopecks
        rules: [],
        discounts: [],
        promo: { id: id(704), code: 'P', percent: 10, amount: null }, // 1.5 → 2
      });
      expect(r.promo?.amount).toBe(2);
      expect(r.total).toBe(13);
    });
  });

  describe('invalid input', () => {
    const base = { timezone: MSK, hall: HALL, rules: [], discounts: [] };
    it.each([
      ['ends == starts', { starts_at: '2030-01-07T07:00:00Z', ends_at: '2030-01-07T07:00:00Z' }],
      ['ends < starts', { starts_at: '2030-01-07T08:00:00Z', ends_at: '2030-01-07T07:00:00Z' }],
      ['garbage instant', { starts_at: 'nope', ends_at: '2030-01-07T07:00:00Z' }],
      ['seconds', { starts_at: '2030-01-07T07:00:30Z', ends_at: '2030-01-07T08:00:00Z' }],
      [
        'bad timezone',
        { timezone: 'Mars/Olympus', starts_at: '2030-01-07T07:00:00Z', ends_at: '2030-01-07T08:00:00Z' },
      ],
      [
        'empty timezone',
        { timezone: '', starts_at: '2030-01-07T07:00:00Z', ends_at: '2030-01-07T08:00:00Z' },
      ],
      [
        'longer than MAX_PRICED_MINUTES',
        {
          starts_at: '2030-01-01T00:00:00Z',
          ends_at: new Date(Date.parse('2030-01-01T00:00:00Z') + (MAX_PRICED_MINUTES + 1) * 60_000),
        },
      ],
    ])('%s → RangeError', (_name, over) => {
      expect(() => calculatePrice({ ...base, ...over } as PriceInput)).toThrow(RangeError);
    });

    it('exactly MAX_PRICED_MINUTES is fine', () => {
      const s = Date.parse('2030-01-01T00:00:00Z');
      const r = calculatePrice({
        ...base,
        starts_at: new Date(s),
        ends_at: new Date(s + MAX_PRICED_MINUTES * 60_000),
      });
      expect(r.lines.reduce((a, l) => a + l.minutes, 0)).toBe(MAX_PRICED_MINUTES);
    });
  });
});

describe('rateAt', () => {
  const day = rule({ time_from: '09:00', time_to: '17:00', price_per_hour: 111 });
  const special = rule({
    hall_id: HALL.id,
    weekdays: [1],
    time_from: '12:00',
    time_to: '13:00',
    price_per_hour: 222,
  });
  const rules = [day, special];
  const r = (local: string, zone = MSK) => rateAt({ timezone: zone, hall: HALL, rules, at: at(local, zone) });

  it.each([
    [`${MON}T08:59`, 100_000, null],
    [`${MON}T09:00`, 111, 'day'],
    [`${MON}T12:00`, 222, 'special'],
    [`${MON}T12:59`, 222, 'special'],
    [`${MON}T13:00`, 111, 'day'],
    [`${MON}T17:00`, 100_000, null],
    [`${TUE}T12:30`, 111, 'day'],
  ])('%s → %s', (local, rate, which) => {
    const res = r(local);
    expect(res.price_per_hour).toBe(rate);
    expect(res.rule_id).toBe(which === 'day' ? day.id : which === 'special' ? special.id : null);
  });

  it('throws on a bad timezone', () => {
    expect(() => rateAt({ timezone: 'Nope/Nope', hall: HALL, rules, at: new Date() })).toThrow(RangeError);
  });
});

// ── property-based checks (deterministic PRNG, no extra deps) ───────────────
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ZONES = [
  'Europe/Moscow',
  'Europe/Berlin',
  'America/New_York',
  'Asia/Kolkata',
  'Australia/Lord_Howe',
  'UTC',
];
const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

function randomCase(rnd: () => number, n: number) {
  const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  const zone = ZONES[int(0, ZONES.length - 1)]!;
  const rules: PricingRule[] = [];
  const ruleCount = int(0, 7);
  for (let i = 0; i < ruleCount; i += 1) {
    const from = int(0, 47) * 30;
    const to = int(from / 30 + 1, 48) * 30;
    const weekdays = ALL_DAYS.filter(() => rnd() < 0.6);
    rules.push({
      id: id(10_000 + n * 10 + i),
      hall_id: [null, null, HALL.id, OTHER_HALL][int(0, 3)]!,
      name: `r${i}`,
      weekdays: weekdays.length ? weekdays : [int(1, 7)],
      time_from: hm(from),
      time_to: hm(to),
      price_per_hour: int(0, 500_000) + (rnd() < 0.3 ? 1 : 0),
      priority: int(-2, 3),
    });
  }
  const discounts: PricingDurationDiscount[] = Array.from({ length: int(0, 3) }, (_, i) => ({
    id: id(20_000 + n * 10 + i),
    hall_id: [null, HALL.id, OTHER_HALL][int(0, 2)]!,
    min_duration_min: int(1, 16) * 30,
    percent: int(1, 60),
  }));
  // Start somewhere in 2030 (covers DST transitions of the chosen zones), on a 5-minute grid.
  const start = Date.parse('2030-01-01T00:00:00Z') + int(0, 364 * 24 * 12) * 5 * 60_000;
  const minutes = int(1, 48 * 12) * 5;
  const hall = { id: HALL.id, base_price_per_hour: int(0, 300_000) + 1 };
  return { zone, rules, discounts, hall, start, end: start + minutes * 60_000, minutes };
}

describe('calculatePrice — properties', () => {
  const N = 250;
  const cases = Array.from({ length: N }, (_, n) => randomCase(mulberry32(1000 + n), n));
  const run = (c: (typeof cases)[number], from: number, to: number, withDiscounts = false) =>
    calculatePrice({
      timezone: c.zone,
      hall: c.hall,
      starts_at: new Date(from),
      ends_at: new Date(to),
      rules: c.rules,
      discounts: withDiscounts ? c.discounts : [],
    });

  it('lines are contiguous, cover the booking, never cross local midnight, and match the schema', () => {
    for (const c of cases) {
      const r = run(c, c.start, c.end, true);
      expect(PriceBreakdown.safeParse(r).success).toBe(true);
      expect(Date.parse(r.lines[0]!.starts_at)).toBe(c.start);
      expect(Date.parse(r.lines.at(-1)!.ends_at)).toBe(c.end);
      let total = 0;
      r.lines.forEach((l, i) => {
        if (i > 0) expect(l.starts_at).toBe(r.lines[i - 1]!.ends_at);
        expect(l.minutes).toBe((Date.parse(l.ends_at) - Date.parse(l.starts_at)) / 60_000);
        expect(l.minutes).toBeGreaterThan(0);
        expect(l.amount).toBe(amountFor(l.price_per_hour, l.minutes));
        const d1 = DateTime.fromISO(l.starts_at, { zone: c.zone }).toISODate();
        const d2 = DateTime.fromMillis(Date.parse(l.ends_at) - 1, { zone: c.zone }).toISODate();
        expect(d1).toBe(d2);
        total += l.minutes;
      });
      expect(total).toBe(c.minutes);
      expect(r.subtotal).toBe(r.lines.reduce((s, l) => s + l.amount, 0));
      const dd = r.duration_discount?.amount ?? 0;
      expect(r.total).toBe(r.subtotal - dd);
      expect(r.total).toBeGreaterThanOrEqual(0);
    }
  });

  it('every minute of a line is priced at rateAt() of that minute (oracle), and lines are maximal', () => {
    for (const c of cases.slice(0, 120)) {
      const r = run(c, c.start, c.end);
      for (const l of r.lines) {
        for (let t = Date.parse(l.starts_at); t < Date.parse(l.ends_at); t += 5 * 60_000) {
          const ra = rateAt({ timezone: c.zone, hall: c.hall, rules: c.rules, at: new Date(t) });
          expect([ra.price_per_hour, ra.rule_id]).toEqual([l.price_per_hour, l.rule_id]);
        }
      }
      // adjacent lines within one local day never share the same rule (otherwise they should be merged)
      r.lines.slice(1).forEach((l, i) => {
        const prev = r.lines[i]!;
        const sameDay =
          DateTime.fromISO(prev.starts_at, { zone: c.zone }).toISODate() ===
          DateTime.fromISO(l.starts_at, { zone: c.zone }).toISODate();
        if (sameDay) expect([prev.rule_id, prev.price_per_hour]).not.toEqual([l.rule_id, l.price_per_hour]);
      });
    }
  });

  it('additivity: splitting at a line boundary keeps the subtotal exactly', () => {
    for (const c of cases) {
      const whole = run(c, c.start, c.end);
      for (const l of whole.lines.slice(1)) {
        const t = Date.parse(l.starts_at);
        expect(run(c, c.start, t).subtotal + run(c, t, c.end).subtotal).toBe(whole.subtotal);
      }
    }
  });

  it('splitting at an arbitrary minute changes the subtotal by at most 1 kopeck (rounding)', () => {
    for (const c of cases) {
      if (c.minutes < 10) continue;
      const rnd = mulberry32(c.start);
      const t = c.start + (1 + Math.floor(rnd() * (c.minutes / 5 - 1))) * 5 * 60_000;
      const whole = run(c, c.start, c.end).subtotal;
      const parts = run(c, c.start, t).subtotal + run(c, t, c.end).subtotal;
      expect(Math.abs(parts - whole)).toBeLessThanOrEqual(1);
    }
  });

  it('subtotal is within ±0.5 kopeck per line of the exact (unrounded) price', () => {
    for (const c of cases) {
      const r = run(c, c.start, c.end);
      const exact = r.lines.reduce((s, l) => s + (l.price_per_hour * l.minutes) / 60, 0);
      expect(Math.abs(r.subtotal - exact)).toBeLessThanOrEqual(0.5 * r.lines.length + 1e-9);
    }
  });

  it('extending a booking never makes it cheaper (no discounts)', () => {
    for (const c of cases.slice(0, 100)) {
      expect(run(c, c.start, c.end + 30 * 60_000).subtotal).toBeGreaterThanOrEqual(
        run(c, c.start, c.end).subtotal,
      );
    }
  });

  it('result does not depend on the order of rules or discounts', () => {
    for (const c of cases.slice(0, 100)) {
      const a = run(c, c.start, c.end, true);
      const b = calculatePrice({
        timezone: c.zone,
        hall: c.hall,
        starts_at: new Date(c.start),
        ends_at: new Date(c.end),
        rules: [...c.rules].reverse(),
        discounts: [...c.discounts].reverse(),
      });
      expect(b).toEqual(a);
    }
  });

  it('duration discount is the max applicable percent; promos only lower the total', () => {
    for (const c of cases) {
      const r = run(c, c.start, c.end, true);
      const applicable = c.discounts.filter(
        (d) => (d.hall_id === null || d.hall_id === c.hall.id) && d.min_duration_min <= c.minutes,
      );
      expect(r.duration_discount?.percent ?? null).toBe(
        applicable.length ? Math.max(...applicable.map((d) => d.percent)) : null,
      );
      const withPromo = calculatePrice({
        timezone: c.zone,
        hall: c.hall,
        starts_at: new Date(c.start),
        ends_at: new Date(c.end),
        rules: c.rules,
        discounts: c.discounts,
        promo: { id: id(1), code: 'P', percent: 1 + (c.minutes % 100), amount: null },
      });
      expect(withPromo.total).toBeLessThanOrEqual(r.total);
      expect(withPromo.total).toBe(r.total - withPromo.promo!.amount);
      expect(withPromo.total).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('night tariffs across midnight (time_to < time_from)', () => {
  it('splitOvernightRules: evening part on the weekdays, morning part on the following ones (7 → 1)', () => {
    const r = rule({ weekdays: [5, 7], time_from: '22:00', time_to: '02:00', price_per_hour: 50_000 });
    expect(splitOvernightRules([r])).toEqual([
      { ...r, time_to: '24:00' },
      { ...r, weekdays: [6, 1], time_from: '00:00' },
    ]);
    const toMidnight = rule({ time_from: '22:00', time_to: '00:00', price_per_hour: 1 });
    expect(splitOvernightRules([toMidnight])).toEqual([{ ...toMidnight, time_to: '24:00' }]);
    const plain = rule({ time_from: '10:00', time_to: '24:00', price_per_hour: 1 });
    expect(splitOvernightRules([plain])).toEqual([plain]);
  });

  it('prices both sides of midnight and keeps lines split at midnight; rateAt agrees', () => {
    const night = rule({ weekdays: [5], time_from: '22:00', time_to: '02:00', price_per_hour: 50_000 });
    // 2030-01-11 is a Friday.
    const p = price({ from: '2030-01-11T21:00', to: '2030-01-12T03:00', rules: [night] });
    expect(p.lines.map((l) => [l.minutes, l.price_per_hour, l.rule_id])).toEqual([
      [60, 100_000, null],
      [120, 50_000, night.id],
      [120, 50_000, night.id],
      [60, 100_000, null],
    ]);
    const rate = (local: string) =>
      rateAt({ timezone: MSK, hall: HALL, rules: [night], at: at(local) }).price_per_hour;
    expect(rate('2030-01-12T01:30')).toBe(50_000); // Saturday morning, started Friday
    expect(rate('2030-01-12T22:30')).toBe(100_000); // Saturday evening: not a listed weekday
    expect(rate('2030-01-11T01:30')).toBe(100_000); // Friday morning: belongs to Thursday's night
  });
});
