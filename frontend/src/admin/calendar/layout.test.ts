import { describe, expect, it } from 'vitest';
import {
  buildRows,
  cellState,
  dayWindow,
  durationOptions,
  formatDuration,
  gridStep,
  isoToLocalMinutes,
  isoWeekdayOf,
  layoutBookings,
  localMinutesToIso,
  openRangesFor,
  openRangesAcrossMidnight,
  startOptions,
} from './layout';
import { dayRange } from './dayRange';
import { booking, hall } from '../test/fixtures';

const MSK = 'Europe/Moscow';
const DATE = '2030-01-07'; // Monday

describe('time conversion', () => {
  it('weekday of a local date', () => {
    expect(isoWeekdayOf('2030-01-07')).toBe(1);
    expect(isoWeekdayOf('2030-01-13')).toBe(7);
  });

  it('converts local minutes ↔ UTC ISO in the business timezone', () => {
    expect(localMinutesToIso(DATE, 10 * 60, MSK)).toBe('2030-01-07T07:00:00.000Z');
    expect(isoToLocalMinutes('2030-01-07T07:00:00Z', DATE, MSK)).toBe(600);
    // 24:00 = next local midnight
    expect(localMinutesToIso(DATE, 1440, MSK)).toBe('2030-01-07T21:00:00.000Z');
    // Instants of other days map outside 0..1440
    expect(isoToLocalMinutes('2030-01-06T20:00:00Z', DATE, MSK)).toBe(-60);
    expect(isoToLocalMinutes('2030-01-07T22:00:00Z', DATE, MSK)).toBe(1440 + 60);
  });

  it('does not depend on the browser timezone (uses the business timezone)', () => {
    expect(localMinutesToIso(DATE, 9 * 60, 'Asia/Vladivostok')).toBe('2030-01-06T23:00:00.000Z');
    expect(isoToLocalMinutes('2030-01-06T23:00:00Z', DATE, 'Asia/Vladivostok')).toBe(540);
  });

  it('handles DST days (wall clock, not elapsed minutes)', () => {
    // Europe/Berlin springs forward 2030-03-31 02:00 → 03:00
    const iso = localMinutesToIso('2030-03-31', 10 * 60, 'Europe/Berlin');
    expect(iso).toBe('2030-03-31T08:00:00.000Z');
    expect(isoToLocalMinutes(iso, '2030-03-31', 'Europe/Berlin')).toBe(600);
    const r = dayRange('2030-03-31', 'Europe/Berlin');
    expect(r).toEqual({ from: '2030-03-30T23:00:00.000Z', to: '2030-03-31T22:00:00.000Z' });
  });
});

describe('grid geometry', () => {
  it('open ranges for the weekday, sorted, with 24:00', () => {
    const h = hall({
      working_hours: [
        { weekday: 1, opens_at: '18:00', closes_at: '24:00' },
        { weekday: 1, opens_at: '09:00', closes_at: '13:00' },
        { weekday: 2, opens_at: '10:00', closes_at: '20:00' },
      ],
    });
    expect(openRangesFor(h, DATE)).toEqual([
      { start: 540, end: 780 },
      { start: 1080, end: 1440 },
    ]);
    expect(openRangesFor(h, '2030-01-13')).toEqual([]);
  });

  it('touching and overlapping intervals are merged like on the server', () => {
    const h = hall({
      working_hours: [
        { weekday: 1, opens_at: '12:15', closes_at: '18:00' },
        { weekday: 1, opens_at: '09:00', closes_at: '12:15' },
        { weekday: 1, opens_at: '17:00', closes_at: '19:00' },
        { weekday: 1, opens_at: '20:00', closes_at: '22:00' },
      ],
    });
    expect(openRangesFor(h, DATE)).toEqual([
      { start: 540, end: 1140 },
      { start: 1200, end: 1320 },
    ]);
    expect(startOptions(openRangesFor(h, DATE), 30)).not.toContain(12 * 60 + 15);
  });

  it('grid step is the smallest hall step clamped to 15..60', () => {
    expect(gridStep([])).toBe(30);
    expect(gridStep([hall({ slot_step_min: 60 }), hall({ slot_step_min: 30 })])).toBe(30);
    expect(gridStep([hall({ slot_step_min: 5 })])).toBe(15);
    expect(gridStep([hall({ slot_step_min: 60 })])).toBe(60);
  });

  it('window spans earliest open to latest close in whole hours, widened by bookings', () => {
    const a = hall({ working_hours: [{ weekday: 1, opens_at: '09:30', closes_at: '21:15' }] });
    const b = hall({ working_hours: [{ weekday: 1, opens_at: '11:00', closes_at: '23:00' }] });
    expect(dayWindow([a, b], DATE)).toEqual({ start: 540, end: 1380 });
    expect(dayWindow([a], DATE, [{ start: 420, end: 480 }])).toEqual({ start: 420, end: 1320 });
    // clipped to the day
    expect(dayWindow([a], DATE, [{ start: -60, end: 1500 }])).toEqual({ start: 0, end: 1440 });
    // closed everywhere → default 09–21
    expect(dayWindow([hall({ working_hours: [] })], DATE)).toEqual({ start: 540, end: 1260 });
  });

  it('rows cover the window', () => {
    expect(buildRows({ start: 540, end: 660 }, 30)).toEqual([540, 570, 600, 630]);
  });

  it('cell state: busy > closed > past > free', () => {
    const open = [{ start: 540, end: 1380 }];
    const busy = [{ start: 600, end: 720 }];
    expect(cellState(600, 30, open, busy, null)).toBe('busy');
    expect(cellState(690, 30, open, busy, null)).toBe('busy');
    expect(cellState(720, 30, open, busy, null)).toBe('free');
    expect(cellState(510, 30, open, busy, null)).toBe('closed');
    expect(cellState(1380, 30, open, busy, null)).toBe('closed');
    expect(cellState(750, 30, open, busy, 800)).toBe('past');
    expect(cellState(600, 30, open, busy, 800)).toBe('busy');
    // a cell straddling the close is not bookable
    expect(cellState(1365, 30, open, [], null)).toBe('closed');
  });
});

describe('layoutBookings', () => {
  const window = { start: 540, end: 1380 };
  it('positions bookings by local time', () => {
    const b = booking({ starts_at: '2030-01-07T07:00:00Z', ends_at: '2030-01-07T09:00:00Z' }); // 10–12 MSK
    const [block] = layoutBookings([b], DATE, MSK, window, 1);
    expect(block).toMatchObject({ start: 600, end: 720, top: 60, height: 120, lane: 0, lanes: 1 });
    expect(block!.clippedStart).toBe(false);
  });

  it('clips bookings crossing the window and drops ones outside', () => {
    const late = booking({ starts_at: '2030-01-07T19:00:00Z', ends_at: '2030-01-07T22:00:00Z' }); // 22:00–01:00
    const other = booking({ starts_at: '2030-01-08T07:00:00Z', ends_at: '2030-01-08T08:00:00Z' });
    const blocks = layoutBookings([late, other], DATE, MSK, window, 1);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ top: 780, height: 60, clippedEnd: true });
  });

  it('puts overlapping bookings (e.g. a cancelled one) in side-by-side lanes', () => {
    const a = booking({ starts_at: '2030-01-07T07:00:00Z', ends_at: '2030-01-07T09:00:00Z' });
    const c = booking({
      starts_at: '2030-01-07T08:00:00Z',
      ends_at: '2030-01-07T10:00:00Z',
      status: 'cancelled',
    });
    const after = booking({ starts_at: '2030-01-07T12:00:00Z', ends_at: '2030-01-07T13:00:00Z' });
    const blocks = layoutBookings([after, c, a], DATE, MSK, window, 1);
    const byId = Object.fromEntries(blocks.map((x) => [x.booking.id, x]));
    expect(byId[a.id]).toMatchObject({ lane: 0, lanes: 2 });
    expect(byId[c.id]).toMatchObject({ lane: 1, lanes: 2 });
    expect(byId[after.id]).toMatchObject({ lane: 0, lanes: 1 });
  });

  it('back-to-back bookings do not share lanes', () => {
    const a = booking({ starts_at: '2030-01-07T07:00:00Z', ends_at: '2030-01-07T08:00:00Z' });
    const b = booking({ starts_at: '2030-01-07T08:00:00Z', ends_at: '2030-01-07T09:00:00Z' });
    const blocks = layoutBookings([a, b], DATE, MSK, window, 1);
    expect(blocks.map((x) => x.lanes)).toEqual([1, 1]);
  });
});

describe('durationOptions / startOptions', () => {
  const h = { min_duration_min: 60, slot_step_min: 30 };
  const open = [{ start: 540, end: 780 }];

  it('durations from min in step increments until close', () => {
    expect(durationOptions(h, 600, open)).toEqual([60, 90, 120, 150, 180]);
    expect(durationOptions(h, 720, open)).toEqual([60]);
    expect(durationOptions(h, 750, open)).toEqual([]);
    expect(durationOptions(h, 800, open)).toEqual([]);
  });

  it('stops before the next busy range and rejects starts inside busy', () => {
    const busy = [{ start: 690, end: 720 }];
    expect(durationOptions(h, 540, open, busy)).toEqual([60, 90, 120, 150]);
    expect(durationOptions(h, 690, open, busy)).toEqual([]);
    expect(durationOptions(h, 720, open, busy)).toEqual([60]);
  });

  it('min duration not a multiple of step rounds up to the step', () => {
    expect(durationOptions({ min_duration_min: 45, slot_step_min: 30 }, 540, open).slice(0, 2)).toEqual([
      60, 90,
    ]);
  });

  it('start options step from each opening', () => {
    expect(startOptions([{ start: 555, end: 660 }], 30)).toEqual([555, 585, 615, 645]);
  });

  it('formats durations in Russian', () => {
    expect(formatDuration(90)).toBe('1 ч 30 мин');
    expect(formatDuration(120)).toBe('2 ч');
    expect(formatDuration(45)).toBe('45 мин');
  });
});

describe('openRangesAcrossMidnight', () => {
  it('appends the next day 00:00 interval at +1440 when the day runs until 24:00', () => {
    const h = {
      working_hours: [
        { weekday: 2, opens_at: '18:00', closes_at: '24:00' },
        { weekday: 3, opens_at: '00:00', closes_at: '03:00' },
        { weekday: 3, opens_at: '10:00', closes_at: '20:00' },
      ],
    };
    expect(openRangesAcrossMidnight(h, '2030-01-08')).toEqual([{ start: 1080, end: 1620 }]);
    expect(
      durationOptions(
        { min_duration_min: 60, slot_step_min: 60 },
        1380,
        openRangesAcrossMidnight(h, '2030-01-08'),
      ),
    ).toEqual([60, 120, 180, 240]);
    // Wednesday itself closes at 20:00 → nothing appended
    expect(openRangesAcrossMidnight(h, '2030-01-09')).toEqual([
      { start: 0, end: 180 },
      { start: 600, end: 1200 },
    ]);
  });
});
