import { describe, expect, it } from 'vitest';
import type { AvailabilitySlot } from '@hb/shared';
import { at, makeSlots } from '../test-utils';
import {
  applySlotClick,
  canStartAt,
  changeCount,
  estimatePrice,
  formatDuration,
  freeRunLength,
  hallPriceLabel,
  ignoredTapReason,
  minSlots,
  nightContinuation,
  priceRange,
  resolveSelection,
  selectionRange,
  slotStates,
  type SlotRules,
} from './slots';

const RULES: SlotRules = { stepMin: 30, minDurationMin: 60 };
// 09:00–13:00 in 30-min slots: idx 0=09:00 … 7=12:30. 11:00 (idx 4) is busy.
const SLOTS = makeSlots('09:00', '13:00', { unavailable: ['11:00'] });
const idx = (hm: string) => SLOTS.findIndex((s) => s.starts_at === at(hm));

describe('minSlots', () => {
  it('rounds the minimum duration up to whole slots', () => {
    expect(minSlots({ stepMin: 30, minDurationMin: 60 })).toBe(2);
    expect(minSlots({ stepMin: 30, minDurationMin: 45 })).toBe(2);
    expect(minSlots({ stepMin: 60, minDurationMin: 30 })).toBe(1);
    expect(minSlots({ stepMin: 15, minDurationMin: 0 })).toBe(1);
  });
});

describe('freeRunLength / canStartAt', () => {
  it('counts consecutive available slots until a busy one', () => {
    expect(freeRunLength(SLOTS, idx('09:00'))).toBe(4);
    expect(freeRunLength(SLOTS, idx('10:30'))).toBe(1);
    expect(freeRunLength(SLOTS, idx('11:00'))).toBe(0);
    expect(freeRunLength(SLOTS, idx('11:30'))).toBe(3);
  });

  it('stops at a gap between working-hour intervals (non-contiguous slots)', () => {
    const morning = makeSlots('09:00', '10:00');
    const evening = makeSlots('18:00', '19:00');
    const split = [...morning, ...evening];
    expect(freeRunLength(split, 0)).toBe(2);
    expect(freeRunLength(split, 1)).toBe(1);
    expect(canStartAt(split, 1, RULES)).toBe(false);
  });

  it('a start needs room for the minimum duration', () => {
    expect(canStartAt(SLOTS, idx('10:00'), RULES)).toBe(true);
    expect(canStartAt(SLOTS, idx('10:30'), RULES)).toBe(false); // 11:00 busy
    expect(canStartAt(SLOTS, idx('12:30'), RULES)).toBe(false); // closes at 13:00
    expect(canStartAt(SLOTS, idx('11:00'), RULES)).toBe(false);
  });
});

describe('applySlotClick', () => {
  it('first click selects the minimum duration from that slot', () => {
    expect(applySlotClick(SLOTS, null, idx('09:30'), RULES)).toEqual({ start: at('09:30'), count: 2 });
  });

  it('click on a busy slot changes nothing', () => {
    const sel = { start: at('09:00'), count: 2 };
    expect(applySlotClick(SLOTS, sel, idx('11:00'), RULES)).toBe(sel);
    expect(applySlotClick(SLOTS, null, idx('11:00'), RULES)).toBeNull();
  });

  it('click later in the free run extends the end to that slot (inclusive)', () => {
    const sel = { start: at('09:00'), count: 2 };
    expect(applySlotClick(SLOTS, sel, idx('10:30'), RULES)).toEqual({ start: at('09:00'), count: 4 });
  });

  it('click inside the selection shrinks the end, never below the minimum', () => {
    const sel = { start: at('09:00'), count: 4 };
    expect(applySlotClick(SLOTS, sel, idx('10:00'), RULES)).toEqual({ start: at('09:00'), count: 3 });
    expect(applySlotClick(SLOTS, sel, idx('09:30'), RULES)).toEqual({ start: at('09:00'), count: 2 });
  });

  it('click on the start slot clears the selection', () => {
    expect(applySlotClick(SLOTS, { start: at('09:00'), count: 3 }, idx('09:00'), RULES)).toBeNull();
  });

  it('click beyond a busy slot starts a new selection there', () => {
    const sel = { start: at('09:00'), count: 2 };
    expect(applySlotClick(SLOTS, sel, idx('11:30'), RULES)).toEqual({ start: at('11:30'), count: 2 });
  });

  it('click before the start starts a new selection', () => {
    const sel = { start: at('10:00'), count: 2 };
    expect(applySlotClick(SLOTS, sel, idx('09:00'), RULES)).toEqual({ start: at('09:00'), count: 2 });
  });

  it('a "tail" slot (too short to start) only works as an end', () => {
    // 10:30 cannot start (11:00 busy) …
    expect(applySlotClick(SLOTS, null, idx('10:30'), RULES)).toBeNull();
    // … but extends a selection that starts earlier.
    expect(applySlotClick(SLOTS, { start: at('10:00'), count: 2 }, idx('10:30'), RULES)).toEqual({
      start: at('10:00'),
      count: 2,
    });
    // With an unrelated selection elsewhere, the selection is kept.
    const other = { start: at('11:30'), count: 2 };
    expect(applySlotClick(SLOTS, other, idx('10:30'), RULES)).toEqual(other);
  });

  it('a stale selection (slot got taken) is replaced or dropped', () => {
    const stale = { start: at('10:30'), count: 2 }; // overlaps busy 11:00
    expect(applySlotClick(SLOTS, stale, idx('09:00'), RULES)).toEqual({ start: at('09:00'), count: 2 });
    expect(applySlotClick(SLOTS, stale, idx('12:30'), RULES)).toBeNull();
  });

  it('ignores out-of-range indexes', () => {
    expect(applySlotClick(SLOTS, null, 99, RULES)).toBeNull();
  });
});

describe('changeCount (duration stepper)', () => {
  it('adds and removes one slot within [minimum, free run]', () => {
    const sel = { start: at('09:00'), count: 2 };
    expect(changeCount(SLOTS, sel, 1, RULES)).toEqual({ start: at('09:00'), count: 3 });
    expect(changeCount(SLOTS, { start: at('09:00'), count: 4 }, 1, RULES).count).toBe(4);
    expect(changeCount(SLOTS, sel, -1, RULES).count).toBe(2);
  });
});

describe('resolveSelection', () => {
  it('returns index and maximal count for a valid selection', () => {
    expect(resolveSelection(SLOTS, { start: at('09:30'), count: 2 }, RULES)).toEqual({
      start: at('09:30'),
      count: 2,
      index: 1,
      maxCount: 3,
    });
  });

  it('matches start instants regardless of ISO formatting', () => {
    const start = new Date(at('09:30')).toISOString(); // with milliseconds
    expect(resolveSelection(SLOTS, { start, count: 2 }, RULES)?.index).toBe(1);
  });

  it('rejects selections below minimum, overlapping busy time, or unknown starts', () => {
    expect(resolveSelection(SLOTS, { start: at('09:00'), count: 1 }, RULES)).toBeNull();
    expect(resolveSelection(SLOTS, { start: at('10:00'), count: 3 }, RULES)).toBeNull();
    expect(resolveSelection(SLOTS, { start: at('08:00'), count: 2 }, RULES)).toBeNull();
    expect(resolveSelection(SLOTS, null, RULES)).toBeNull();
  });
});

describe('slotStates', () => {
  it('classifies every slot', () => {
    const states = slotStates(SLOTS, { start: at('09:00'), count: 2 }, RULES);
    expect(states).toEqual([
      'selected', // 09:00
      'selected', // 09:30
      'startable', // 10:00
      'tail', // 10:30 — only 30 min before busy 11:00
      'unavailable', // 11:00
      'startable', // 11:30
      'startable', // 12:00
      'tail', // 12:30 — closes at 13:00
    ]);
  });

  it('with no selection nothing is selected', () => {
    expect(slotStates(SLOTS, null, RULES)).not.toContain('selected');
  });
});

describe('selectionRange / estimatePrice', () => {
  const priced = makeSlots('17:00', '20:00', { price: (hm) => (hm >= '18:00' ? 200000 : 100000) });

  it('derives start, end and minutes', () => {
    expect(selectionRange(priced, { start: at('17:30'), count: 3 }, RULES)).toEqual({
      starts_at: at('17:30'),
      ends_at: at('19:00'),
      minutes: 90,
    });
    expect(selectionRange(priced, null, RULES)).toBeNull();
  });

  it('sums per-slot rates across tariff boundaries', () => {
    // 17:30–18:00 at 1000 ₽/h (500 ₽) + 18:00–19:00 at 2000 ₽/h (2000 ₽)
    expect(estimatePrice(priced, { start: at('17:30'), count: 3 }, RULES)).toBe(250000);
    expect(estimatePrice(priced, null, RULES)).toBeNull();
  });

  it('rounds each slot to kopecks', () => {
    const odd: AvailabilitySlot[] = makeSlots('10:00', '11:00', { step: 20, price: () => 100 });
    // 100 * 20/60 = 33.33 → 33 per slot
    expect(estimatePrice(odd, { start: at('10:00'), count: 3 }, { stepMin: 20, minDurationMin: 60 })).toBe(
      99,
    );
  });
});

describe('priceRange / formatDuration', () => {
  it('ignores unavailable slots in the price range', () => {
    const slots = makeSlots('09:00', '11:00', {
      unavailable: ['10:30'],
      price: (hm) => (hm === '10:30' ? 999900 : hm < '10:00' ? 100000 : 150000),
    });
    expect(priceRange(slots)).toEqual({ min: 100000, max: 150000 });
    expect(priceRange(makeSlots('09:00', '10:00', { unavailable: ['09:00', '09:30'] }))).toBeNull();
  });

  it('formats durations in Russian', () => {
    expect(formatDuration(30)).toBe('30 мин');
    expect(formatDuration(60)).toBe('1 ч');
    expect(formatDuration(150)).toBe('2 ч 30 мин');
  });
});

describe('night continuation (bookings across midnight)', () => {
  const NEXT = '2030-01-16';
  const evening = makeSlots('22:00', '24:00');
  const night = makeSlots('00:00', '03:00', { date: NEXT, unavailable: ['02:00'] });

  it('takes the contiguous free run of the next day starting at midnight', () => {
    const cont = nightContinuation(evening, night);
    expect(cont.map((s) => s.starts_at)).toEqual([
      at('00:00', NEXT),
      at('00:30', NEXT),
      at('01:00', NEXT),
      at('01:30', NEXT),
    ]);
    // Not contiguous with the day (day closes at 23:00) → nothing.
    expect(nightContinuation(makeSlots('20:00', '23:00'), night)).toEqual([]);
    // Capped
    expect(nightContinuation(evening, night, 60)).toHaveLength(2);
  });

  it('lets a selection start before midnight and end after it; night slots never start one', () => {
    const slots = [...evening, ...nightContinuation(evening, night)];
    const rules: SlotRules = { ...RULES, startableCount: evening.length };
    const i2330 = slots.findIndex((s) => s.starts_at === at('23:30'));
    const i0030 = slots.findIndex((s) => s.starts_at === at('00:30', NEXT));
    // 23:30 + 1 h now fits by crossing midnight
    expect(canStartAt(slots, i2330, rules)).toBe(true);
    const sel = applySlotClick(
      slots,
      null,
      slots.findIndex((s) => s.starts_at === at('23:00')),
      rules,
    );
    const extended = applySlotClick(slots, sel, i0030, rules);
    expect(selectionRange(slots, extended, rules)).toEqual({
      starts_at: at('23:00'),
      ends_at: at('01:00', NEXT),
      minutes: 120,
    });
    // A first tap on a night slot does nothing and is explained
    expect(applySlotClick(slots, null, i0030, rules)).toBeNull();
    expect(ignoredTapReason(slots, null, i0030, rules)).toEqual({ kind: 'next-day' });
    expect(slotStates(slots, null, rules)[i0030]).toBe('tail');
    expect(resolveSelection(slots, { start: at('00:30', NEXT), count: 2 }, rules)).toBeNull();
  });
});

describe('ignoredTapReason', () => {
  it('explains a tail tap (too little free time before busy / closing), null for taps that act', () => {
    expect(ignoredTapReason(SLOTS, null, idx('10:30'), RULES)).toEqual({
      kind: 'too-short',
      runEndsAt: at('11:00'),
      next: SLOTS[idx('11:00')],
    });
    expect(ignoredTapReason(SLOTS, null, idx('12:30'), RULES)).toEqual({
      kind: 'too-short',
      runEndsAt: at('13:00'),
      next: null,
    });
    expect(ignoredTapReason(SLOTS, null, idx('09:00'), RULES)).toBeNull();
    expect(ignoredTapReason(SLOTS, null, idx('11:00'), RULES)).toBeNull(); // unavailable: disabled anyway
    // Extending a selection to the tail slot works → nothing to explain
    expect(ignoredTapReason(SLOTS, { start: at('10:00'), count: 2 }, idx('10:30'), RULES)).toBeNull();
  });
});

describe('hallPriceLabel', () => {
  const day = (prices: number[], available = true) => ({
    hall_id: 'h',
    open: prices.length ? [{ start: '09:00', end: '12:00' }] : [],
    busy: [],
    slots: prices.map((price_per_hour, i) => ({
      starts_at: at(`${String(9 + i).padStart(2, '0')}:00`),
      ends_at: at(`${String(10 + i).padStart(2, '0')}:00`),
      available,
      price_per_hour,
    })),
  });
  const norm = (s: string | null) => s?.replace(/\s/g, ' ');

  it('says which day the price is for (a range when the day has several tariffs)', () => {
    // 2030-01-19 is a Saturday
    expect(norm(hallPriceLabel(day([120_000]) as never, '2030-01-19'))).toBe('1 200 ₽/ч на сб, 19 янв.');
    expect(norm(hallPriceLabel(day([200_000, 300_000]) as never, '2030-01-15'))).toBe(
      '2 000–3 000 ₽/ч на вт, 15 янв.',
    );
  });

  it('a fully booked day still shows its prices; closed or loading → nothing', () => {
    expect(norm(hallPriceLabel(day([150_000], false) as never, '2030-01-15'))).toBe(
      '1 500 ₽/ч на вт, 15 янв.',
    );
    expect(hallPriceLabel(day([]) as never, '2030-01-15')).toBeNull();
    expect(hallPriceLabel(undefined, '2030-01-15')).toBeNull();
  });
});
