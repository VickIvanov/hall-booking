/**
 * Working-hours editing model. The API stores a flat list of {weekday, opens_at, closes_at}; the editor works
 * per weekday (several intervals a day, empty day = closed).
 */
import { hmToMinutes, type WorkingHoursInterval } from '@hb/shared';
import { weekdayShort } from '../../lib/format';

export interface TimeRange {
  opens_at: string;
  closes_at: string;
}

/** Index 0 = Monday … 6 = Sunday. */
export type WeekSchedule = TimeRange[][];

export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

export function emptyWeek(): WeekSchedule {
  return WEEKDAYS.map(() => []);
}

export function toWeekSchedule(intervals: readonly WorkingHoursInterval[]): WeekSchedule {
  const week = emptyWeek();
  for (const i of intervals) week[i.weekday - 1]!.push({ opens_at: i.opens_at, closes_at: i.closes_at });
  for (const day of week) day.sort((a, b) => a.opens_at.localeCompare(b.opens_at));
  return week;
}

export function fromWeekSchedule(week: WeekSchedule): WorkingHoursInterval[] {
  return week.flatMap((day, idx) =>
    [...day]
      .sort((a, b) => a.opens_at.localeCompare(b.opens_at))
      .map((r) => ({ weekday: idx + 1, opens_at: r.opens_at, closes_at: r.closes_at })),
  );
}

export type SchedulePresetId = 'daily-9-23' | 'weekdays-weekend' | 'daily-0-24';

export const SCHEDULE_PRESETS: { id: SchedulePresetId; label: string; description: string }[] = [
  { id: 'daily-9-23', label: 'Каждый день 09–23', description: 'Без выходных, с 9 утра до 11 вечера' },
  {
    id: 'weekdays-weekend',
    label: 'Будни / выходные',
    description: 'Пн–Пт 09:00–23:00, Сб–Вс 10:00–22:00',
  },
  { id: 'daily-0-24', label: 'Круглосуточно', description: 'Каждый день 00:00–24:00' },
];

export function presetSchedule(id: SchedulePresetId): WeekSchedule {
  switch (id) {
    case 'daily-9-23':
      return WEEKDAYS.map(() => [{ opens_at: '09:00', closes_at: '23:00' }]);
    case 'weekdays-weekend':
      return WEEKDAYS.map((d) =>
        d <= 5 ? [{ opens_at: '09:00', closes_at: '23:00' }] : [{ opens_at: '10:00', closes_at: '22:00' }],
      );
    case 'daily-0-24':
      return WEEKDAYS.map(() => [{ opens_at: '00:00', closes_at: '24:00' }]);
  }
}

const HM_RE = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;

/** Per-range error messages for one day (same length as `day`; null = ok). */
export function validateDay(day: readonly TimeRange[]): (string | null)[] {
  const errors: (string | null)[] = day.map((r) => {
    if (!HM_RE.test(r.opens_at) || r.opens_at === '24:00') return 'Неверное время открытия';
    if (!HM_RE.test(r.closes_at)) return 'Неверное время закрытия';
    if (hmToMinutes(r.closes_at) <= hmToMinutes(r.opens_at)) return 'Закрытие должно быть позже открытия';
    return null;
  });
  const order = day
    .map((r, idx) => ({ r, idx }))
    .filter(({ idx }) => errors[idx] === null)
    .sort((a, b) => hmToMinutes(a.r.opens_at) - hmToMinutes(b.r.opens_at));
  for (let k = 1; k < order.length; k++) {
    const prev = order[k - 1]!;
    const cur = order[k]!;
    if (hmToMinutes(cur.r.opens_at) < hmToMinutes(prev.r.closes_at)) {
      errors[cur.idx] = 'Интервал пересекается с другим';
    }
  }
  return errors;
}

export function scheduleHasErrors(week: WeekSchedule): boolean {
  return week.some((day) => validateDay(day).some((e) => e !== null));
}

function dayKey(day: readonly TimeRange[]): string {
  return day.map((r) => `${r.opens_at}-${r.closes_at}`).join(',');
}

function dayLabel(day: readonly TimeRange[]): string {
  return day.length === 0 ? 'выходной' : day.map((r) => `${r.opens_at}–${r.closes_at}`).join(', ');
}

/** Human summary grouping consecutive equal days: «Пн–Пт 09:00–23:00; Сб–Вс 10:00–22:00». */
export function summarizeSchedule(intervals: readonly WorkingHoursInterval[]): string {
  const week = toWeekSchedule(intervals);
  if (week.every((d) => d.length === 0)) return 'Закрыт все дни';
  const groups: { from: number; to: number; day: TimeRange[] }[] = [];
  week.forEach((day, idx) => {
    const last = groups[groups.length - 1];
    if (last && dayKey(last.day) === dayKey(day)) last.to = idx;
    else groups.push({ from: idx, to: idx, day });
  });
  if (groups.length === 1) return `Ежедневно ${dayLabel(groups[0]!.day)}`;
  return groups
    .map((g) => {
      const days =
        g.from === g.to ? weekdayShort(g.from + 1) : `${weekdayShort(g.from + 1)}–${weekdayShort(g.to + 1)}`;
      return `${days} ${dayLabel(g.day)}`;
    })
    .join('; ');
}

/** Time options "00:00".."24:00" with the given step, for selects. */
export function timeOptions(stepMin: number, { includeEnd = false } = {}): string[] {
  const out: string[] = [];
  for (let m = 0; m < 24 * 60; m += stepMin) {
    out.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  if (includeEnd) out.push('24:00');
  return out;
}
