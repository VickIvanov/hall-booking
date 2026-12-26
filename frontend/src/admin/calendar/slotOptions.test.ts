import { describe, expect, it } from 'vitest';
import { computeSlotOptions, nowMinutesFor } from './slotOptions';
import { booking, hall, HALL_A, HALL_B } from '../test/fixtures';

const MSK = 'Europe/Moscow';
const FUTURE = '2030-01-07';
const now = new Date('2029-06-01T12:00:00Z');

describe('computeSlotOptions', () => {
  const halls = [hall(), hall({ id: HALL_B, name: 'Малый', working_hours: [] })];
  const busy = booking({ starts_at: '2030-01-07T07:00:00Z', ends_at: '2030-01-07T09:00:00Z' }); // 10–12

  it('excludes busy starts and defaults the duration to the shortest valid', () => {
    const r = computeSlotOptions({
      halls,
      value: { hallId: HALL_A, date: FUTURE, start: 540, duration: null },
      bookings: [busy],
      tz: MSK,
      now,
    });
    expect(r.starts).not.toContain(600);
    expect(r.starts).not.toContain(570); // only 30 min before busy < min duration 60
    expect(r.starts).toContain(540);
    expect(r.starts).toContain(720);
    expect(r.durations).toEqual([60]);
    expect(r.value.duration).toBe(60);
    expect(r.problem).toBeNull();
  });

  it('ignores the booking being moved and cancelled bookings', () => {
    const cancelled = booking({
      starts_at: '2030-01-07T09:00:00Z',
      ends_at: '2030-01-07T10:00:00Z',
      status: 'cancelled',
    });
    const r = computeSlotOptions({
      halls,
      value: { hallId: HALL_A, date: FUTURE, start: 600, duration: 120 },
      bookings: [busy, cancelled],
      tz: MSK,
      now,
      excludeBookingId: busy.id,
    });
    expect(r.problem).toBeNull();
    expect(r.durations).toContain(240);
  });

  it('reports problems in Russian', () => {
    const base = { bookings: [busy], tz: MSK, now };
    expect(
      computeSlotOptions({
        ...base,
        halls,
        value: { hallId: null, date: FUTURE, start: null, duration: null },
      }).problem,
    ).toBe('Выберите зал');
    expect(
      computeSlotOptions({
        ...base,
        halls,
        value: { hallId: HALL_B, date: FUTURE, start: null, duration: null },
      }).problem,
    ).toBe('Зал в этот день закрыт');
    expect(
      computeSlotOptions({
        ...base,
        halls,
        value: { hallId: HALL_A, date: FUTURE, start: 600, duration: 60 },
      }).problem,
    ).toMatch(/недоступно/);
    expect(
      computeSlotOptions({
        ...base,
        halls,
        value: { hallId: HALL_A, date: FUTURE, start: 720, duration: 45 },
      }).problem,
    ).toBe('Выберите доступную длительность');
  });

  it('past dates have no free starts', () => {
    const r = computeSlotOptions({
      halls,
      value: { hallId: HALL_A, date: '2020-01-06', start: null, duration: null },
      bookings: [],
      tz: MSK,
      now,
    });
    expect(r.starts).toEqual([]);
    expect(r.problem).toBe('На эту дату нет свободного времени');
  });
});

describe('nowMinutesFor', () => {
  it('is null for future dates, Infinity for past, local minutes for today', () => {
    const t = new Date();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: MSK }).format(t);
    expect(nowMinutesFor('2999-01-01', MSK, t)).toBeNull();
    expect(nowMinutesFor('2000-01-01', MSK, t)).toBe(Infinity);
    const m = nowMinutesFor(today, MSK, t)!;
    expect(m).toBeGreaterThanOrEqual(0);
    expect(m).toBeLessThan(1440);
  });
});
