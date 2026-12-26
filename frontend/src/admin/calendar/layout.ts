/**
 * Pure layout math for the admin day calendar. All positions are "local minutes": wall-clock minutes from the
 * local midnight of the selected date in the business timezone (may be < 0 or > 1440 for bookings that
 * cross midnight; they are clipped to the visible window).
 */
import { hmToMinutes, minutesToHm, type BookingDto, type HallDto } from '@hb/shared';
import { dayjs } from '../../lib/dayjs';

export interface MinuteRange {
  start: number;
  end: number;
}

/** ISO weekday (1..7) of a local date "YYYY-MM-DD". */
export function isoWeekdayOf(date: string): number {
  return dayjs(date, 'YYYY-MM-DD').isoWeekday();
}

/** UTC ISO instant → wall-clock minutes relative to local midnight of `date` in `tz`. */
export function isoToLocalMinutes(iso: string, date: string, tz: string): number {
  const local = dayjs(iso).tz(tz);
  const dayOffset = dayjs(local.format('YYYY-MM-DD')).diff(dayjs(date), 'day');
  return dayOffset * 1440 + local.hour() * 60 + local.minute();
}

/** Wall-clock minutes on local `date` (may be ≥ 1440 → next day) → UTC ISO. */
export function localMinutesToIso(date: string, minutes: number, tz: string): string {
  const dayOffset = Math.floor(minutes / 1440);
  const rest = minutes - dayOffset * 1440;
  const day = dayjs(date).add(dayOffset, 'day').format('YYYY-MM-DD');
  return dayjs.tz(`${day} ${minutesToHm(rest)}`, 'YYYY-MM-DD HH:mm', tz).toISOString();
}

/** Sorts and merges overlapping or touching ranges (09–12:15 + 12:15–18 → 09–18), like the server does. */
export function mergeRanges(ranges: readonly MinuteRange[]): MinuteRange[] {
  const sorted = [...ranges].filter((r) => r.end > r.start).sort((a, b) => a.start - b.start);
  const out: MinuteRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/**
 * Open intervals of a hall on a local date, merged: the server builds the slot grid from the start of the merged
 * interval, so 09:00–12:15 + 12:15–18:00 with a 30-min step gives 12:00, 12:30 … (never 12:15).
 */
export function openRangesFor(hall: Pick<HallDto, 'working_hours'>, date: string): MinuteRange[] {
  const weekday = isoWeekdayOf(date);
  return mergeRanges(
    hall.working_hours
      .filter((i) => i.weekday === weekday)
      .map((i) => ({ start: hmToMinutes(i.opens_at), end: hmToMinutes(i.closes_at) })),
  );
}

/**
 * Open intervals of `date` continued past midnight: when the day's hours run until 24:00 and the next day opens at
 * 00:00, the next day's first interval is appended at +1440 (one night, e.g. Tue 18–24 + Wed 00–03 → 1080..1620),
 * so a booking can start late in the evening and end after midnight, as the server allows.
 */
export function openRangesAcrossMidnight(hall: Pick<HallDto, 'working_hours'>, date: string): MinuteRange[] {
  const today = openRangesFor(hall, date);
  if (!today.some((r) => r.end >= 1440)) return today;
  const nextDate = dayjs(date, 'YYYY-MM-DD').add(1, 'day').format('YYYY-MM-DD');
  const night = openRangesFor(hall, nextDate)
    .filter((r) => r.start === 0)
    .map((r) => ({ start: 1440, end: 1440 + r.end }));
  return mergeRanges([...today, ...night]);
}

/** Row granularity: the smallest hall slot step, clamped to 15..60 to keep the grid readable. */
export function gridStep(halls: readonly Pick<HallDto, 'slot_step_min'>[]): number {
  if (halls.length === 0) return 30;
  const min = Math.min(...halls.map((h) => h.slot_step_min));
  return Math.min(60, Math.max(15, min));
}

const DEFAULT_WINDOW: MinuteRange = { start: 9 * 60, end: 21 * 60 };

/**
 * Visible time window: from the earliest opening to the latest closing among halls (whole hours), widened to
 * include bookings of the day. Defaults to 09–21 when everything is closed.
 */
export function dayWindow(
  halls: readonly Pick<HallDto, 'working_hours'>[],
  date: string,
  bookingRanges: readonly MinuteRange[] = [],
): MinuteRange {
  const ranges = [...halls.flatMap((h) => openRangesFor(h, date)), ...bookingRanges].map((r) => ({
    start: Math.max(0, r.start),
    end: Math.min(1440, r.end),
  }));
  const valid = ranges.filter((r) => r.end > r.start);
  if (valid.length === 0) return DEFAULT_WINDOW;
  const start = Math.floor(Math.min(...valid.map((r) => r.start)) / 60) * 60;
  const end = Math.ceil(Math.max(...valid.map((r) => r.end)) / 60) * 60;
  return { start, end };
}

/** Row start minutes covering the window. */
export function buildRows(window: MinuteRange, step: number): number[] {
  const rows: number[] = [];
  for (let m = window.start; m < window.end; m += step) rows.push(m);
  return rows;
}

export function rangesOverlap(a: MinuteRange, b: MinuteRange): boolean {
  return a.start < b.end && b.start < a.end;
}

export function isInsideOpen(range: MinuteRange, open: readonly MinuteRange[]): boolean {
  return open.some((o) => o.start <= range.start && range.end <= o.end);
}

export type CellState = 'free' | 'busy' | 'closed' | 'past';

/** State of a grid cell [start, start+step) for a hall. Busy wins over past so past bookings stay visible. */
export function cellState(
  start: number,
  step: number,
  open: readonly MinuteRange[],
  busy: readonly MinuteRange[],
  nowMinutes: number | null,
): CellState {
  const cell = { start, end: start + step };
  if (busy.some((b) => rangesOverlap(cell, b))) return 'busy';
  if (!isInsideOpen(cell, open)) return 'closed';
  if (nowMinutes !== null && cell.start < nowMinutes) return 'past';
  return 'free';
}

export interface BookingBlock {
  booking: BookingDto;
  /** Unclipped local minutes. */
  start: number;
  end: number;
  /** Pixel geometry inside the hall column. */
  top: number;
  height: number;
  /** Side-by-side lane when bookings overlap visually (e.g. cancelled shown with active ones). */
  lane: number;
  lanes: number;
  clippedStart: boolean;
  clippedEnd: boolean;
}

/** Positions bookings of ONE hall in the visible window, assigning lanes to overlapping ones. */
export function layoutBookings(
  bookings: readonly BookingDto[],
  date: string,
  tz: string,
  window: MinuteRange,
  pxPerMin: number,
): BookingBlock[] {
  const items = bookings
    .map((booking) => ({
      booking,
      start: isoToLocalMinutes(booking.starts_at, date, tz),
      end: isoToLocalMinutes(booking.ends_at, date, tz),
    }))
    .filter((b) => b.end > window.start && b.start < window.end)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  // Greedy lane assignment within clusters of transitively overlapping bookings.
  const result: BookingBlock[] = [];
  let cluster: BookingBlock[] = [];
  let clusterEnd = -Infinity;
  const laneEnds: number[] = [];
  const flush = () => {
    const lanes = Math.max(1, laneEnds.length);
    for (const b of cluster) b.lanes = lanes;
    cluster = [];
    laneEnds.length = 0;
  };
  for (const it of items) {
    if (it.start >= clusterEnd) {
      flush();
      clusterEnd = -Infinity;
    }
    let lane = laneEnds.findIndex((end) => end <= it.start);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(it.end);
    } else laneEnds[lane] = it.end;
    const visStart = Math.max(it.start, window.start);
    const visEnd = Math.min(it.end, window.end);
    const block: BookingBlock = {
      ...it,
      top: (visStart - window.start) * pxPerMin,
      height: Math.max(1, (visEnd - visStart) * pxPerMin),
      lane,
      lanes: 1,
      clippedStart: it.start < window.start,
      clippedEnd: it.end > window.end,
    };
    cluster.push(block);
    result.push(block);
    clusterEnd = Math.max(clusterEnd, it.end);
  }
  flush();
  return result;
}

/** The server rejects bookings longer than a day (422 «Бронирование не может быть длиннее суток»). */
export const MAX_BOOKING_MINUTES = 24 * 60;

/**
 * Valid durations (minutes) for a booking starting at `start`: from min_duration in slot_step increments, not
 * past the end of the open interval containing the start, not into the next busy range and at most a day.
 */
export function durationOptions(
  hall: Pick<HallDto, 'min_duration_min' | 'slot_step_min'>,
  start: number,
  open: readonly MinuteRange[],
  busy: readonly MinuteRange[] = [],
): number[] {
  const container = open.find((o) => o.start <= start && start < o.end);
  if (!container) return [];
  const nextBusy = busy.filter((b) => b.start >= start).reduce((acc, b) => Math.min(acc, b.start), Infinity);
  if (busy.some((b) => b.start < start && start < b.end)) return [];
  const limit = Math.min(container.end, nextBusy);
  const step = hall.slot_step_min;
  const first = Math.ceil(hall.min_duration_min / step) * step;
  const out: number[] = [];
  for (let d = first; start + d <= limit && d <= MAX_BOOKING_MINUTES; d += step) out.push(d);
  return out;
}

/** «1 ч 30 мин», «2 ч», «45 мин». */
export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

/** Start times (local minutes) inside open hours, every `step` from each opening, for the create/move forms. */
export function startOptions(open: readonly MinuteRange[], step: number): number[] {
  const out: number[] = [];
  for (const o of open) {
    for (let m = o.start; m < o.end; m += step) out.push(m);
  }
  return out;
}
