/**
 * Business-local wall-clock ↔ UTC instants (luxon). Working hours are stored as local "HH:MM" per ISO weekday;
 * these helpers turn them into absolute [start, end) intervals so all comparisons happen on real instants
 * (DST-safe: a local time that does not exist is shifted forward by luxon).
 */
import { DateTime } from 'luxon';
import { hmToMinutes } from '@hb/shared';

export interface Interval {
  start: Date;
  end: Date;
}

export interface WorkingHoursLike {
  weekday: number;
  opens_at: string;
  closes_at: string;
}

const MINUTE = 60_000;

/** Start of a local calendar date ("YYYY-MM-DD") in the zone. Throws RangeError for invalid input. */
export function localDayStart(date: string, timezone: string): DateTime {
  const dt = DateTime.fromISO(date, { zone: timezone }).startOf('day');
  if (!dt.isValid) throw new RangeError(`Invalid date/timezone: ${date} ${timezone}`);
  return dt;
}

/** [local midnight of date, local midnight of the next date) as UTC instants. */
export function localDayBounds(date: string, timezone: string): Interval {
  const start = localDayStart(date, timezone);
  return { start: start.toJSDate(), end: start.plus({ days: 1 }).toJSDate() };
}

/** Local "HH:MM" (or "HH:MM:SS", or "24:00") on a local day → instant. */
function atLocalMinutes(day: DateTime, minutes: number): DateTime {
  if (minutes >= 24 * 60) return day.plus({ days: 1 }).startOf('day');
  return day.set({ hour: Math.floor(minutes / 60), minute: minutes % 60, second: 0, millisecond: 0 });
}

/** Open intervals of one local date (not merged, sorted by start). */
export function openIntervalsForDate(
  hours: readonly WorkingHoursLike[],
  date: string,
  timezone: string,
): Interval[] {
  const day = localDayStart(date, timezone);
  return hours
    .filter((h) => h.weekday === day.weekday)
    .map((h) => ({
      start: atLocalMinutes(day, hmToMinutes(h.opens_at)).toJSDate(),
      end: atLocalMinutes(day, hmToMinutes(h.closes_at)).toJSDate(),
    }))
    .filter((i) => i.end > i.start)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** Merges overlapping or touching intervals (input in any order). */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start.getTime() - b.start.getTime());
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.start.getTime() <= last.end.getTime()) {
      if (i.end > last.end) last.end = i.end;
    } else {
      out.push({ start: i.start, end: i.end });
    }
  }
  return out;
}

/**
 * Open intervals around [start, end), merged across adjacent intervals and local midnights
 * (e.g. 18:00–24:00 Mon + 00:00–02:00 Tue → one interval), so a booking may span them.
 */
export function mergedOpenIntervalsAround(
  hours: readonly WorkingHoursLike[],
  start: Date,
  end: Date,
  timezone: string,
): Interval[] {
  const first = DateTime.fromJSDate(start, { zone: timezone }).startOf('day').minus({ days: 1 });
  const last = DateTime.fromJSDate(end, { zone: timezone }).startOf('day').plus({ days: 1 });
  const all: Interval[] = [];
  for (let d = first; d <= last; d = d.plus({ days: 1 })) {
    all.push(...openIntervalsForDate(hours, d.toISODate() as string, timezone));
  }
  return mergeIntervals(all);
}

/** The merged open interval fully containing [start, end), or null. */
export function containingOpenInterval(
  hours: readonly WorkingHoursLike[],
  start: Date,
  end: Date,
  timezone: string,
): Interval | null {
  return (
    mergedOpenIntervalsAround(hours, start, end, timezone).find(
      (i) => i.start.getTime() <= start.getTime() && end.getTime() <= i.end.getTime(),
    ) ?? null
  );
}

/**
 * Origin of the hall's slot grid for an instant: the start of that local date's (merged) open interval containing
 * it. Availability and the admin UI build slots per local date from exactly these interval starts, so validation
 * must use the same origin — not the start of an interval merged across midnight (09:10–24:00 + 00:00–02:00 would
 * otherwise shift every after-midnight slot by 10 minutes). Null when the instant is not inside open hours.
 */
export function slotGridOrigin(hours: readonly WorkingHoursLike[], at: Date, timezone: string): Date | null {
  const date = DateTime.fromJSDate(at, { zone: timezone }).toISODate() as string;
  const interval = mergeIntervals(openIntervalsForDate(hours, date, timezone)).find(
    (i) => i.start.getTime() <= at.getTime() && at.getTime() < i.end.getTime(),
  );
  return interval?.start ?? null;
}

export function minutesBetween(start: Date, end: Date): number {
  return (end.getTime() - start.getTime()) / MINUTE;
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * MINUTE);
}

export function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end;
}
