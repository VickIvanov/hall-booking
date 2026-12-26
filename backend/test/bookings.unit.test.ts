/** Pure unit tests for the booking time / slot logic (no database). */
import { describe, expect, it } from 'vitest';
import type { Hall } from '../src/db/types';
import {
  containingOpenInterval,
  localDayBounds,
  mergeIntervals,
  openIntervalsForDate,
} from '../src/modules/bookings/local-time';
import { seriesOccurrences } from '../src/modules/bookings/series';
import { canClientCancel, cancelDeadline } from '../src/modules/bookings/client';
import { slotViolation } from '../src/modules/bookings/validation';
import { hallAvailability } from '../src/modules/bookings/availability';

const d = (iso: string) => new Date(iso);
const every = (opens: string, closes: string) =>
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: opens, closes_at: closes }));

const hall = (over: Partial<Hall> = {}): Hall => ({
  id: '00000000-0000-0000-0000-000000000001',
  business_id: '00000000-0000-0000-0000-000000000002',
  location_id: '00000000-0000-0000-0000-000000000003',
  name: 'Зал',
  description: null,
  capacity: null,
  area_m2: null,
  base_price_per_hour: 100000,
  min_duration_min: 60,
  slot_step_min: 30,
  is_active: true,
  sort_order: 0,
  created_at: new Date(),
  updated_at: new Date(),
  ...over,
});

describe('local time helpers', () => {
  it('local day bounds follow the zone, incl. a 23-hour DST day', () => {
    expect(localDayBounds('2030-01-08', 'Europe/Moscow')).toEqual({
      start: d('2030-01-07T21:00:00Z'),
      end: d('2030-01-08T21:00:00Z'),
    });
    const dst = localDayBounds('2030-03-31', 'Europe/Berlin');
    expect((dst.end.getTime() - dst.start.getTime()) / 3_600_000).toBe(23);
  });

  it('open intervals for a date honour weekday, Postgres "HH:MM:SS" and 24:00', () => {
    const hours = [
      { weekday: 2, opens_at: '09:00:00', closes_at: '12:00:00' },
      { weekday: 2, opens_at: '18:00', closes_at: '24:00:00' },
      { weekday: 3, opens_at: '10:00', closes_at: '11:00' },
    ];
    expect(openIntervalsForDate(hours, '2030-01-08', 'Europe/Moscow')).toEqual([
      { start: d('2030-01-08T06:00:00Z'), end: d('2030-01-08T09:00:00Z') },
      { start: d('2030-01-08T15:00:00Z'), end: d('2030-01-08T21:00:00Z') },
    ]);
    expect(openIntervalsForDate(hours, '2030-01-07', 'Europe/Moscow')).toEqual([]);
  });

  it('merges touching / overlapping intervals', () => {
    expect(
      mergeIntervals([
        { start: d('2030-01-01T12:00:00Z'), end: d('2030-01-01T14:00:00Z') },
        { start: d('2030-01-01T09:00:00Z'), end: d('2030-01-01T12:00:00Z') },
        { start: d('2030-01-01T13:00:00Z'), end: d('2030-01-01T15:00:00Z') },
        { start: d('2030-01-01T16:00:00Z'), end: d('2030-01-01T17:00:00Z') },
      ]),
    ).toEqual([
      { start: d('2030-01-01T09:00:00Z'), end: d('2030-01-01T15:00:00Z') },
      { start: d('2030-01-01T16:00:00Z'), end: d('2030-01-01T17:00:00Z') },
    ]);
  });

  it('finds the containing open interval across midnight', () => {
    const hours = [
      { weekday: 2, opens_at: '20:00', closes_at: '24:00' },
      { weekday: 3, opens_at: '00:00', closes_at: '02:00' },
    ];
    // 23:00 Tue → 01:00 Wed Moscow
    expect(
      containingOpenInterval(hours, d('2030-01-08T20:00:00Z'), d('2030-01-08T22:00:00Z'), 'Europe/Moscow'),
    ).toEqual({
      start: d('2030-01-08T17:00:00Z'),
      end: d('2030-01-08T23:00:00Z'),
    });
    expect(
      containingOpenInterval(hours, d('2030-01-08T22:00:00Z'), d('2030-01-09T00:00:00Z'), 'Europe/Moscow'),
    ).toBeNull();
  });
});

describe('slotViolation', () => {
  const base = {
    timezone: 'Europe/Moscow',
    hours: every('09:00', '23:00').map((h, i) => ({ id: String(i), hall_id: 'h', ...h })),
    now: d('2030-01-01T00:00:00Z'),
  };
  const check = (start: string, end: string, over: Partial<Hall> = {}, now = base.now) =>
    slotViolation({ ...base, hall: hall(over), start: d(start), end: d(end), now })?.code ?? null;

  it('accepts a valid slot and reports each rule', () => {
    expect(check('2030-01-08T07:00:00Z', '2030-01-08T08:00:00Z')).toBeNull();
    expect(check('2030-01-08T07:00:00Z', '2030-01-08T08:00:00Z', { is_active: false })).toBe('HALL_INACTIVE');
    expect(check('2030-01-08T07:00:00Z', '2030-01-08T07:30:00Z')).toBe('INVALID_DURATION');
    expect(check('2030-01-08T07:00:00Z', '2030-01-08T08:10:00Z')).toBe('INVALID_DURATION');
    expect(check('2030-01-08T07:10:00Z', '2030-01-08T08:10:00Z')).toBe('INVALID_DURATION');
    expect(check('2030-01-08T07:00:30Z', '2030-01-08T08:00:30Z')).toBe('INVALID_DURATION');
    expect(check('2030-01-08T07:00:00Z', '2030-01-08T07:00:00Z')).toBe('INVALID_DURATION');
    expect(check('2030-01-08T07:00:00Z', '2030-01-09T08:00:00Z')).toBe('INVALID_DURATION'); // > 24h
    expect(check('2030-01-08T05:00:00Z', '2030-01-08T06:00:00Z')).toBe('OUTSIDE_WORKING_HOURS');
    expect(check('2030-01-08T07:00:00Z', '2030-01-08T08:00:00Z', {}, d('2030-01-08T07:00:01Z'))).toBe(
      'IN_PAST',
    );
    // starting exactly "now" is allowed
    expect(check('2030-01-08T07:00:00Z', '2030-01-08T08:00:00Z', {}, d('2030-01-08T07:00:00Z'))).toBeNull();
    // step 60: 90 min is not a multiple
    expect(check('2030-01-08T07:00:00Z', '2030-01-08T08:30:00Z', { slot_step_min: 60 })).toBe(
      'INVALID_DURATION',
    );
  });

  it('uses the per-day grid of availability when an off-grid opening continues across midnight', () => {
    // Every day 00:00–02:00 + 09:10–24:00 (Moscow). The interval merged across midnight starts at 09:10 the
    // previous day, but availability builds the grid per local date: 00:00, 00:30, 01:00 and 09:10, 09:40, ...
    const hours = [1, 2, 3, 4, 5, 6, 7]
      .flatMap((weekday) => [
        { weekday, opens_at: '00:00', closes_at: '02:00' },
        { weekday, opens_at: '09:10', closes_at: '24:00' },
      ])
      .map((h, i) => ({ id: String(i), hall_id: 'h', ...h }));
    const at = (start: string, end: string) =>
      slotViolation({ ...base, hours, hall: hall(), start: d(start), end: d(end) })?.code ?? null;
    const date = '2030-01-08';
    const day = hallAvailability(
      'Europe/Moscow',
      hall(),
      hours,
      [],
      date,
      { rules: [], discounts: [] },
      base.now,
    );
    const starts = day.slots.map((s) => s.starts_at);
    expect(starts.slice(0, 3)).toEqual([
      '2030-01-07T21:00:00.000Z', // 00:00
      '2030-01-07T21:30:00.000Z',
      '2030-01-07T22:00:00.000Z',
    ]);
    expect(starts[4]).toBe('2030-01-08T06:10:00.000Z'); // 09:10
    // Every slot availability offers as a start of a 60-min booking is accepted by validation…
    for (const s of day.slots) {
      const end = new Date(new Date(s.starts_at).getTime() + 3_600_000).toISOString();
      const fits =
        day.open.some((o) => o.starts_at <= s.starts_at && end <= o.ends_at) ||
        // 23:30–00:30 continues into the next day's 00:00 interval
        s.starts_at >= '2030-01-08T20:00:00.000Z';
      if (fits) expect(at(s.starts_at, end), s.starts_at).toBeNull();
    }
    // …including a booking crossing midnight from the evening interval into the 00:00 one.
    expect(at('2030-01-08T20:40:00Z', '2030-01-08T21:40:00Z')).toBeNull(); // 23:40–00:40
    // Off-grid starts are still rejected.
    expect(at('2030-01-07T21:10:00Z', '2030-01-07T22:10:00Z')).toBe('INVALID_DURATION'); // 00:10
    expect(at('2030-01-08T06:00:00Z', '2030-01-08T07:00:00Z')).toBe('OUTSIDE_WORKING_HOURS'); // 09:00
    expect(at('2030-01-08T06:30:00Z', '2030-01-08T07:30:00Z')).toBe('INVALID_DURATION'); // 09:30
  });
});

describe('series occurrences', () => {
  it('keeps the local wall-clock time across DST and honours interval_weeks', () => {
    const occ = seriesOccurrences('Europe/Berlin', d('2030-03-26T17:00:00Z'), 60, 3, 1);
    expect(occ.map((o) => o.start.toISOString())).toEqual([
      '2030-03-26T17:00:00.000Z', // 18:00 CET
      '2030-04-02T16:00:00.000Z', // 18:00 CEST
      '2030-04-09T16:00:00.000Z',
    ]);
    expect(occ.every((o) => o.end.getTime() - o.start.getTime() === 3_600_000)).toBe(true);
    expect(seriesOccurrences('Europe/Moscow', d('2030-01-01T10:00:00Z'), 60, 2, 3)[1]!.start).toEqual(
      d('2030-01-22T10:00:00Z'),
    );
  });
});

describe('client cancel policy', () => {
  const starts = d('2030-01-08T10:00:00Z');
  it('deadline = start − policy hours; cancelled or started bookings cannot be cancelled', () => {
    expect(cancelDeadline(starts, 24)).toEqual(d('2030-01-07T10:00:00Z'));
    expect(canClientCancel({ status: 'confirmed', starts_at: starts }, 24, d('2030-01-07T10:00:00Z'))).toBe(
      true,
    );
    expect(canClientCancel({ status: 'confirmed', starts_at: starts }, 24, d('2030-01-07T10:00:01Z'))).toBe(
      false,
    );
    expect(canClientCancel({ status: 'confirmed', starts_at: starts }, 0, d('2030-01-08T09:59:59Z'))).toBe(
      true,
    );
    expect(canClientCancel({ status: 'confirmed', starts_at: starts }, 0, starts)).toBe(false);
    expect(canClientCancel({ status: 'cancelled', starts_at: starts }, 0, d('2030-01-01T00:00:00Z'))).toBe(
      false,
    );
  });
});
