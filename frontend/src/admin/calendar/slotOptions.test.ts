import { describe, expect, it } from 'vitest';
import { computeSlotOptions, nowMinutesFor, startUnavailableReason } from './slotOptions';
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
    ).toBe('Это время занято бронированием 10:00–12:00');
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

describe('computeSlotOptions with touching working-hour intervals', () => {
  // Server merges 09:00–12:15 + 12:15–18:00 into 09:00–18:00 and builds the 30-min grid from 09:00.
  const split = hall({
    slot_step_min: 30,
    min_duration_min: 60,
    working_hours: [
      { weekday: 1, opens_at: '12:15', closes_at: '18:00' },
      { weekday: 1, opens_at: '09:00', closes_at: '12:15' },
    ],
  });

  it('offers start times on the merged grid only (no 12:15, 12:45 …)', () => {
    const r = computeSlotOptions({
      halls: [split],
      value: { hallId: HALL_A, date: FUTURE, start: 12 * 60 + 15, duration: null },
      bookings: [],
      tz: MSK,
      now,
    });
    expect(r.open).toEqual([{ start: 540, end: 1080 }]);
    expect(r.starts).toContain(12 * 60);
    expect(r.starts).toContain(12 * 60 + 30);
    expect(r.starts).not.toContain(12 * 60 + 15);
    expect(r.starts.every((s) => (s - 540) % 30 === 0)).toBe(true);
    expect(r.problem).toBe('Начало должно совпадать с сеткой зала: шаг 30 мин от 09:00');
    expect(r.startProblem?.short).toBe('вне сетки');
  });

  it('durations continue across the touching boundary', () => {
    const r = computeSlotOptions({
      halls: [split],
      value: { hallId: HALL_A, date: FUTURE, start: 11 * 60, duration: null },
      bookings: [],
      tz: MSK,
      now,
    });
    // 11:00 → up to 18:00 = 7 h; before the fix the 09:00–12:15 interval capped it at 1 h
    expect(r.durations.at(-1)).toBe(7 * 60);
    expect(r.problem).toBeNull();
  });
});

describe('computeSlotOptions: specific reason for an unavailable start', () => {
  // Like «Зал А2»: 09:00–13:00 and 14:00–24:00, min 60, step 30 (2030-01-07 is a Monday).
  const a2 = hall({
    working_hours: [
      { weekday: 1, opens_at: '09:00', closes_at: '13:00' },
      { weekday: 1, opens_at: '14:00', closes_at: '24:00' },
    ],
  });
  const at = (start: number, bookings = [] as ReturnType<typeof booking>[]) =>
    computeSlotOptions({
      halls: [a2],
      value: { hallId: HALL_A, date: FUTURE, start, duration: null },
      bookings,
      tz: MSK,
      now,
    });

  it('before a break or closing: not enough time for the minimum duration', () => {
    expect(at(12 * 60 + 30).problem).toBe('До перерыва в 13:00 меньше минимальной длительности (1 ч)');
    expect(at(12 * 60 + 30).startProblem?.short).toBe('мало времени');
    expect(at(23 * 60 + 30).problem).toBe('До закрытия в 24:00 меньше минимальной длительности (1 ч)');
  });

  it('closed, taken by a booking, too close to the next booking, or in the past', () => {
    expect(at(13 * 60 + 30).problem).toBe('Зал в это время закрыт');
    expect(at(13 * 60 + 30).startProblem?.short).toBe('закрыто');
    const b = booking({ starts_at: '2030-01-07T15:00:00Z', ends_at: '2030-01-07T16:00:00Z' }); // 18–19 MSK
    expect(at(18 * 60, [b]).problem).toBe('Это время занято бронированием 18:00–19:00');
    expect(at(18 * 60, [b]).startProblem?.short).toBe('занято');
    expect(at(17 * 60 + 30, [b]).problem).toBe(
      'До бронирования 18:00–19:00 меньше минимальной длительности (1 ч)',
    );
    // Today at 15:00: 14:00 has passed (the hook passes "now" in local minutes for today's date).
    const open = [
      { start: 540, end: 780 },
      { start: 840, end: 1440 },
    ];
    expect(startUnavailableReason(a2, 14 * 60, open, [], 15 * 60)).toEqual({
      short: 'прошло',
      message: 'Это время уже прошло',
    });
  });

  it('a valid start has no start problem', () => {
    expect(at(14 * 60).startProblem).toBeNull();
    expect(at(14 * 60).problem).toBeNull();
  });
});

describe('durations never exceed a day (server MAX_BOOKING_MINUTES = 1440)', () => {
  const allDay = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: '00:00', closes_at: '24:00' }));
  it('a hall open around the clock offers at most 24 h from 00:00', () => {
    const r = computeSlotOptions({
      halls: [hall({ slot_step_min: 60, working_hours: allDay })],
      value: { hallId: HALL_A, date: FUTURE, start: 0, duration: null },
      bookings: [],
      tz: MSK,
      now,
    });
    expect(r.durations.at(-1)).toBe(1440);
    expect(Math.max(...r.durations)).toBeLessThanOrEqual(1440);
  });
  it('a late start may still cross midnight, up to 24 h total', () => {
    const r = computeSlotOptions({
      halls: [hall({ slot_step_min: 60, working_hours: allDay })],
      value: { hallId: HALL_A, date: FUTURE, start: 22 * 60, duration: null },
      bookings: [],
      tz: MSK,
      now,
    });
    expect(r.durations.at(-1)).toBe(1440);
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

describe('computeSlotOptions across midnight', () => {
  // Tue 18:00–24:00, Wed 00:00–03:00 (2030-01-08 is a Tuesday).
  const night = hall({
    slot_step_min: 30,
    min_duration_min: 60,
    working_hours: [
      { weekday: 2, opens_at: '18:00', closes_at: '24:00' },
      { weekday: 3, opens_at: '00:00', closes_at: '03:00' },
    ],
  });
  const TUE = '2030-01-08';

  it('lets a late booking continue into the next day while the hall stays open', () => {
    const r = computeSlotOptions({
      halls: [night],
      value: { hallId: HALL_A, date: TUE, start: 23 * 60, duration: 120 },
      bookings: [],
      tz: MSK,
      now,
    });
    expect(r.problem).toBeNull();
    expect(r.durations).toContain(120); // 23:00 → 01:00
    expect(r.durations.at(-1)).toBe(4 * 60); // until Wed 03:00
    expect(r.starts).toContain(23 * 60 + 30); // 23:30 + 1 h fits only by crossing midnight
    expect(r.starts.every((s) => s < 1440)).toBe(true); // starts stay on the chosen date
  });

  it('a booking after midnight on the next day limits the crossing duration', () => {
    const wedBooking = booking({ starts_at: '2030-01-08T22:00:00Z', ends_at: '2030-01-08T23:00:00Z' }); // Wed 01–02 MSK
    const r = computeSlotOptions({
      halls: [night],
      value: { hallId: HALL_A, date: TUE, start: 23 * 60, duration: null },
      bookings: [wedBooking],
      tz: MSK,
      now,
    });
    expect(r.durations.at(-1)).toBe(120);
  });

  it('does not continue when the next day does not open at 00:00', () => {
    const r = computeSlotOptions({
      halls: [hall({ working_hours: [{ weekday: 2, opens_at: '18:00', closes_at: '24:00' }] })],
      value: { hallId: HALL_A, date: TUE, start: 23 * 60, duration: null },
      bookings: [],
      tz: MSK,
      now,
    });
    expect(r.durations).toEqual([60]);
    expect(r.starts).not.toContain(23 * 60 + 30);
  });
});
