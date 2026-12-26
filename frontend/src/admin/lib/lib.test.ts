import { describe, expect, it } from 'vitest';
import { kopecksToRub, parseRubInput, rubToKopecks } from './money';
import { phoneError } from './phone';
import { safeAdminNext } from './safeNext';
import {
  fromWeekSchedule,
  presetSchedule,
  scheduleHasErrors,
  summarizeSchedule,
  timeOptions,
  toWeekSchedule,
  validateDay,
} from './workingHours';

describe('money', () => {
  it('converts rubles ↔ kopecks without float drift', () => {
    expect(rubToKopecks(1500)).toBe(150000);
    expect(rubToKopecks(0.1 + 0.2)).toBe(30);
    expect(rubToKopecks(19.99)).toBe(1999);
    expect(kopecksToRub(150050)).toBe(1500.5);
  });
  it('parses NumberInput values', () => {
    expect(parseRubInput('')).toBeNull();
    expect(parseRubInput('1 500,5')).toBe(1500.5);
    expect(parseRubInput(12)).toBe(12);
    expect(parseRubInput('abc')).toBeNull();
  });
});

describe('phone validation', () => {
  it('accepts Russian formats and rejects junk', () => {
    expect(phoneError('8 (999) 123-45-67')).toBeNull();
    expect(phoneError('+7 999 123 45 67')).toBeNull();
    expect(phoneError('')).toBe('Укажите телефон клиента');
    expect(phoneError('12')).toBe('Неверный номер телефона');
  });
});

describe('safeAdminNext', () => {
  it('only allows admin paths', () => {
    expect(safeAdminNext('/admin/x/calendar')).toBe('/admin/x/calendar');
    expect(safeAdminNext('https://evil.example')).toBeNull();
    expect(safeAdminNext('//evil.example')).toBeNull();
    expect(safeAdminNext('/me')).toBeNull();
    expect(safeAdminNext(null)).toBeNull();
  });
});

describe('working hours model', () => {
  it('round-trips flat intervals ↔ week schedule (sorted)', () => {
    const flat = [
      { weekday: 1, opens_at: '18:00', closes_at: '22:00' },
      { weekday: 1, opens_at: '09:00', closes_at: '13:00' },
      { weekday: 7, opens_at: '10:00', closes_at: '24:00' },
    ];
    const week = toWeekSchedule(flat);
    expect(week[0]).toEqual([
      { opens_at: '09:00', closes_at: '13:00' },
      { opens_at: '18:00', closes_at: '22:00' },
    ]);
    expect(week[1]).toEqual([]);
    expect(fromWeekSchedule(week)).toEqual([flat[1], flat[0], flat[2]]);
  });

  it('presets', () => {
    expect(fromWeekSchedule(presetSchedule('daily-9-23'))).toHaveLength(7);
    const ww = presetSchedule('weekdays-weekend');
    expect(ww[4]).toEqual([{ opens_at: '09:00', closes_at: '23:00' }]);
    expect(ww[5]).toEqual([{ opens_at: '10:00', closes_at: '22:00' }]);
    expect(presetSchedule('daily-0-24')[0]).toEqual([{ opens_at: '00:00', closes_at: '24:00' }]);
  });

  it('validates order and overlaps per day', () => {
    expect(validateDay([{ opens_at: '09:00', closes_at: '24:00' }])).toEqual([null]);
    expect(validateDay([{ opens_at: '10:00', closes_at: '09:00' }])).toEqual([
      'Закрытие должно быть позже открытия',
    ]);
    expect(
      validateDay([
        { opens_at: '12:00', closes_at: '18:00' },
        { opens_at: '09:00', closes_at: '13:00' },
      ]),
    ).toEqual(['Интервал пересекается с другим', null]);
    // touching intervals are fine
    expect(
      validateDay([
        { opens_at: '09:00', closes_at: '13:00' },
        { opens_at: '13:00', closes_at: '18:00' },
      ]),
    ).toEqual([null, null]);
    expect(validateDay([{ opens_at: '24:00', closes_at: '24:00' }])[0]).toBe('Неверное время открытия');
    expect(scheduleHasErrors(presetSchedule('daily-9-23'))).toBe(false);
  });

  it('summarizes schedules for hall cards', () => {
    expect(summarizeSchedule(fromWeekSchedule(presetSchedule('daily-9-23')))).toBe('Ежедневно 09:00–23:00');
    expect(summarizeSchedule(fromWeekSchedule(presetSchedule('weekdays-weekend')))).toBe(
      'Пн–Пт 09:00–23:00; Сб–Вс 10:00–22:00',
    );
    expect(summarizeSchedule([])).toBe('Закрыт все дни');
    expect(summarizeSchedule([{ weekday: 3, opens_at: '10:00', closes_at: '12:00' }])).toBe(
      'Пн–Вт выходной; Ср 10:00–12:00; Чт–Вс выходной',
    );
  });

  it('time options', () => {
    expect(timeOptions(60)).toHaveLength(24);
    expect(timeOptions(30, { includeEnd: true }).at(-1)).toBe('24:00');
  });
});
