import { DateTime } from 'luxon';
import { sql } from 'kysely';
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
  refund_due: number;
  refund_due_count: number;
  booked_minutes: number;
  open_minutes: number;
}

const emptyAcc = (): Acc => ({
  revenue: 0,
  paid_revenue: 0,
  bookings_count: 0,
  cancelled_count: 0,
  refund_due: 0,
  refund_due_count: 0,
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

/** Booking metrics of one hall on one local day (index into the period's dates). */
export interface AnalyticsCell extends Partial<Omit<Acc, 'open_minutes'>> {
  hall_id: string;
  day: number;
}

/**
 * Booking metrics per (hall, local day). Rules:
 *  - revenue / paid_revenue / bookings_count / cancelled_count / refund_due: attributed to the booking's local start
 *    date; revenue counts non-cancelled bookings, paid_revenue those with payment_status = 'paid'; a cancelled
 *    booking still marked paid is money to return (refund_due), not revenue.
 *  - booked_minutes: minutes of non-cancelled bookings inside each local day (a booking across midnight is split).
 * Reference implementation of the SQL aggregation in businessAnalytics (kept in sync by tests).
 */
export function bookingCells(
  bounds: readonly number[],
  bookings: readonly AnalyticsBooking[],
): AnalyticsCell[] {
  const days = bounds.length - 1;
  const periodStart = bounds[0]!;
  const periodEnd = bounds[days]!;
  /** Index of the local day containing ms (clamped to the period); binary search over midnights. */
  const dayIndexOf = (ms: number) => {
    let lo = 0;
    let hi = days - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bounds[mid]! <= ms) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const cells: AnalyticsCell[] = [];
  for (const b of bookings) {
    const start = b.starts_at.getTime();
    const end = b.ends_at.getTime();
    if (start >= periodStart && start < periodEnd) {
      const day = dayIndexOf(start);
      if (b.status !== 'cancelled') {
        cells.push({
          hall_id: b.hall_id,
          day,
          bookings_count: 1,
          revenue: b.total_price,
          paid_revenue: b.payment_status === 'paid' ? b.total_price : 0,
        });
      } else {
        const refund = b.payment_status === 'paid';
        cells.push({
          hall_id: b.hall_id,
          day,
          cancelled_count: 1,
          refund_due: refund ? b.total_price : 0,
          refund_due_count: refund ? 1 : 0,
        });
      }
    }
    if (b.status === 'cancelled') continue;
    for (let day = dayIndexOf(start); day < days && bounds[day]! < end; day += 1) {
      const overlap = Math.min(end, bounds[day + 1]!) - Math.max(start, bounds[day]!);
      if (overlap > 0) cells.push({ hall_id: b.hall_id, day, booked_minutes: overlap / 60_000 });
    }
  }
  return cells;
}

/**
 * Assembles the response from booking cells plus open minutes (working hours of every listed hall on every day of
 * the period); utilization = booked / open (0 when nothing was open), capped at 1. Cells of unlisted halls are ignored.
 */
export function assembleAnalytics(input: {
  from: string;
  to: string;
  timezone: string;
  halls: readonly AnalyticsHall[];
  cells: readonly AnalyticsCell[];
}): AnalyticsResponse {
  const { from, to, timezone } = input;
  const { dates } = localDays(from, to, timezone);
  const hallAcc = new Map(input.halls.map((h) => [h.id, emptyAcc()]));
  const dayAcc = dates.map(() => emptyAcc());
  const cell = (hallId: string, dayIdx: number, delta: Partial<Acc>) => {
    const h = hallAcc.get(hallId);
    if (!h || !dayAcc[dayIdx]) return;
    add(h, delta);
    add(dayAcc[dayIdx], delta);
  };

  for (const hall of input.halls) {
    dates.forEach((date, idx) => {
      cell(hall.id, idx, { open_minutes: openMinutesOn(date, timezone, hall.working_hours) });
    });
  }
  for (const { hall_id, day, ...delta } of input.cells) cell(hall_id, day, delta);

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

/** Pure aggregation over loaded bookings (unit-testable reference of businessAnalytics). */
export function computeAnalytics(input: {
  from: string;
  to: string;
  timezone: string;
  halls: readonly AnalyticsHall[];
  bookings: readonly AnalyticsBooking[];
}): AnalyticsResponse {
  const { bounds } = localDays(input.from, input.to, input.timezone);
  return assembleAnalytics({ ...input, cells: bookingCells(bounds, input.bookings) });
}

/**
 * Booking metrics are aggregated in Postgres (GROUP BY hall and local day; booked minutes by range intersection with
 * the local days of the period), so a long period of a large tenant never loads its bookings into the API process.
 */
async function sqlBookingCells(
  db: DbOrTrx,
  businessId: string,
  timezone: string,
  from: string,
  days: number,
): Promise<AnalyticsCell[]> {
  const { rows } = await sql<{
    day: number;
    hall_id: string;
    revenue: string;
    paid_revenue: string;
    bookings_count: string;
    cancelled_count: string;
    refund_due: string;
    refund_due_count: string;
    booked_minutes: string;
  }>`
    with days as (
      select (i - 1)::int as day,
             (${from}::date + (i - 1))::timestamp at time zone ${timezone} as lo,
             (${from}::date + i)::timestamp at time zone ${timezone} as hi
      from generate_series(1, ${days}::int) as i
    )
    select d.day, b.hall_id,
      coalesce(sum(b.total_price) filter (where b.status <> 'cancelled' and b.starts_at >= d.lo and b.starts_at < d.hi), 0) as revenue,
      coalesce(sum(b.total_price) filter (where b.status <> 'cancelled' and b.payment_status = 'paid' and b.starts_at >= d.lo and b.starts_at < d.hi), 0) as paid_revenue,
      count(*) filter (where b.status <> 'cancelled' and b.starts_at >= d.lo and b.starts_at < d.hi) as bookings_count,
      count(*) filter (where b.status = 'cancelled' and b.starts_at >= d.lo and b.starts_at < d.hi) as cancelled_count,
      coalesce(sum(b.total_price) filter (where b.status = 'cancelled' and b.payment_status = 'paid' and b.starts_at >= d.lo and b.starts_at < d.hi), 0) as refund_due,
      count(*) filter (where b.status = 'cancelled' and b.payment_status = 'paid' and b.starts_at >= d.lo and b.starts_at < d.hi) as refund_due_count,
      coalesce(sum(extract(epoch from (least(b.ends_at, d.hi) - greatest(b.starts_at, d.lo))) / 60) filter (where b.status <> 'cancelled'), 0) as booked_minutes
    from days d
    join bookings b on b.business_id = ${businessId} and b.starts_at < d.hi and b.ends_at > d.lo
    group by d.day, b.hall_id`.execute(db);
  return rows.map((r) => ({
    hall_id: r.hall_id,
    day: Number(r.day),
    revenue: Number(r.revenue),
    paid_revenue: Number(r.paid_revenue),
    bookings_count: Number(r.bookings_count),
    cancelled_count: Number(r.cancelled_count),
    refund_due: Number(r.refund_due),
    refund_due_count: Number(r.refund_due_count),
    booked_minutes: Number(r.booked_minutes),
  }));
}

/** Loads halls (active ones + inactive ones that have bookings in the period) and aggregates (see sqlBookingCells). */
export async function businessAnalytics(
  db: DbOrTrx,
  business: { id: string; timezone: string },
  from: string,
  to: string,
): Promise<AnalyticsResponse> {
  const { dates } = localDays(from, to, business.timezone);
  const cells = await sqlBookingCells(db, business.id, business.timezone, from, dates.length);
  const bookedHallIds = [...new Set(cells.map((c) => c.hall_id))];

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

  return assembleAnalytics({
    from,
    to,
    timezone: business.timezone,
    halls: halls.map((h) => ({ ...h, working_hours: hours.get(h.id) ?? [] })),
    cells,
  });
}
