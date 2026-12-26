import { DateTime } from 'luxon';
import type { AnalyticsMetrics, AnalyticsResponse, WorkingHoursInterval } from '@hb/shared';
import type { DbOrTrx } from '../../db/index';
import { errors } from '../../lib/errors';
import { loadWorkingHours } from './working-hours';

export const MAX_ANALYTICS_DAYS = 366;

export interface AnalyticsHall {
  id: string;
  name: string;
  working_hours: WorkingHoursInterval[];
}

export interface AnalyticsBooking {
  hall_id: string;
  starts_at: Date;
  ends_at: Date;
  status: 'pending' | 'confirmed' | 'cancelled';
  payment_status: 'unpaid' | 'paid' | 'refunded';
  total_price: number;
}

interface Acc {
  revenue: number;
  paid_revenue: number;
  bookings_count: number;
  cancelled_count: number;
  booked_minutes: number;
  open_minutes: number;
}

const emptyAcc = (): Acc => ({
  revenue: 0,
  paid_revenue: 0,
  bookings_count: 0,
  cancelled_count: 0,
  booked_minutes: 0,
  open_minutes: 0,
});

function finish(acc: Acc): AnalyticsMetrics {
  const ratio = acc.open_minutes > 0 ? Math.min(1, acc.booked_minutes / acc.open_minutes) : 0;
  return {
    ...acc,
    booked_minutes: Math.round(acc.booked_minutes),
    open_minutes: Math.round(acc.open_minutes),
    utilization: Math.round(ratio * 10_000) / 10_000,
  };
}

function add(target: Acc, src: Partial<Acc>): void {
  for (const k of Object.keys(src) as (keyof Acc)[]) target[k] += src[k] ?? 0;
}

/** Local dates from..to inclusive with the UTC instant of each local midnight (+ the one after `to`). */
export function localDays(from: string, to: string, timezone: string): { dates: string[]; bounds: number[] } {
  const start = DateTime.fromISO(from, { zone: timezone }).startOf('day');
  const end = DateTime.fromISO(to, { zone: timezone }).startOf('day');
  if (!start.isValid || !end.isValid) throw errors.validation('Некорректная дата');
  if (end < start) throw errors.validation('Дата «по» раньше даты «с»');
  const days = Math.round(end.diff(start, 'days').days) + 1;
  if (days > MAX_ANALYTICS_DAYS)
    throw errors.validation(`Период не может быть длиннее ${MAX_ANALYTICS_DAYS} дней`);
  const dates: string[] = [];
  const bounds: number[] = [];
  for (let i = 0; i <= days; i += 1) {
    const day = start.plus({ days: i });
    if (i < days) dates.push(day.toISODate()!);
    bounds.push(day.toMillis());
  }
  return { dates, bounds };
}

/** Real (DST-aware) open minutes of one hall on one local date. */
export function openMinutesOn(
  date: string,
  timezone: string,
  hours: readonly WorkingHoursInterval[],
): number {
  const day = DateTime.fromISO(date, { zone: timezone });
  const weekday = day.weekday;
  let total = 0;
  for (const i of hours) {
    if (i.weekday !== weekday) continue;
    const open = DateTime.fromISO(`${date}T${i.opens_at}`, { zone: timezone });
    const close =
      i.closes_at === '24:00'
        ? day.plus({ days: 1 }).startOf('day')
        : DateTime.fromISO(`${date}T${i.closes_at}`, { zone: timezone });
    total += Math.max(0, close.diff(open, 'minutes').minutes);
  }
  return total;
}

/**
 * Pure aggregation (unit-testable). Rules:
 *  - revenue / paid_revenue / bookings_count / cancelled_count: attributed to the booking's local start date;
 *    revenue counts non-cancelled bookings, paid_revenue those with payment_status = 'paid'.
 *  - booked_minutes: minutes of non-cancelled bookings inside each local day (a booking across midnight is split).
 *  - open_minutes: working hours of every listed hall on every day of the period.
 *  - utilization = booked / open (0 when nothing was open), capped at 1.
 */
export function computeAnalytics(input: {
  from: string;
  to: string;
  timezone: string;
  halls: readonly AnalyticsHall[];
  bookings: readonly AnalyticsBooking[];
}): AnalyticsResponse {
  const { from, to, timezone } = input;
  const { dates, bounds } = localDays(from, to, timezone);
  const periodStart = bounds[0]!;
  const periodEnd = bounds[bounds.length - 1]!;

  const hallAcc = new Map(input.halls.map((h) => [h.id, emptyAcc()]));
  const dayAcc = dates.map(() => emptyAcc());
  const cell = (hallId: string, dayIdx: number, delta: Partial<Acc>) => {
    const h = hallAcc.get(hallId);
    if (!h) return;
    add(h, delta);
    add(dayAcc[dayIdx]!, delta);
  };
  /** Index of the local day containing ms (clamped to the period); binary search over midnights. */
  const dayIndexOf = (ms: number) => {
    let lo = 0;
    let hi = dates.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bounds[mid]! <= ms) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  for (const hall of input.halls) {
    dates.forEach((date, idx) => {
      cell(hall.id, idx, { open_minutes: openMinutesOn(date, timezone, hall.working_hours) });
    });
  }

  for (const b of input.bookings) {
    const start = b.starts_at.getTime();
    const end = b.ends_at.getTime();
    if (start >= periodStart && start < periodEnd) {
      const idx = dayIndexOf(start);
      if (b.status === 'cancelled') cell(b.hall_id, idx, { cancelled_count: 1 });
      else
        cell(b.hall_id, idx, {
          bookings_count: 1,
          revenue: b.total_price,
          paid_revenue: b.payment_status === 'paid' ? b.total_price : 0,
        });
    }
    if (b.status === 'cancelled') continue;
    for (let idx = dayIndexOf(start); idx < dates.length && bounds[idx]! < end; idx += 1) {
      const overlap = Math.min(end, bounds[idx + 1]!) - Math.max(start, bounds[idx]!);
      if (overlap > 0) cell(b.hall_id, idx, { booked_minutes: overlap / 60_000 });
    }
  }

  const totals = emptyAcc();
  for (const acc of hallAcc.values()) add(totals, acc);

  return {
    from,
    to,
    timezone,
    totals: finish(totals),
    by_hall: input.halls.map((h) => ({ hall_id: h.id, hall_name: h.name, ...finish(hallAcc.get(h.id)!) })),
    by_day: dates.map((date, idx) => ({ date, ...finish(dayAcc[idx]!) })),
  };
}

/** Loads halls (active ones + inactive ones that have bookings in the period) and bookings, then aggregates. */
export async function businessAnalytics(
  db: DbOrTrx,
  business: { id: string; timezone: string },
  from: string,
  to: string,
): Promise<AnalyticsResponse> {
  const { bounds } = localDays(from, to, business.timezone);
  const periodStart = new Date(bounds[0]!);
  const periodEnd = new Date(bounds[bounds.length - 1]!);

  const bookings = await db
    .selectFrom('bookings')
    .select(['hall_id', 'starts_at', 'ends_at', 'status', 'payment_status', 'total_price'])
    .where('business_id', '=', business.id)
    .where('starts_at', '<', periodEnd)
    .where('ends_at', '>', periodStart)
    .execute();
  const bookedHallIds = [...new Set(bookings.map((b) => b.hall_id))];

  const halls = await db
    .selectFrom('halls')
    .select(['id', 'name'])
    .where('business_id', '=', business.id)
    .where((eb) =>
      bookedHallIds.length > 0
        ? eb.or([eb('is_active', '=', true), eb('id', 'in', bookedHallIds)])
        : eb('is_active', '=', true),
    )
    .orderBy('sort_order')
    .orderBy('name')
    .orderBy('id')
    .execute();
  const hours = await loadWorkingHours(
    db,
    halls.map((h) => h.id),
  );

  return computeAnalytics({
    from,
    to,
    timezone: business.timezone,
    halls: halls.map((h) => ({ ...h, working_hours: hours.get(h.id) ?? [] })),
    bookings,
  });
}
