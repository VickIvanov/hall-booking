/**
 * Availability of halls for one local date: open intervals (working hours), busy intervals (live bookings,
 * no client data) and a slot grid (slot_step_min) with the hourly rate at each slot start.
 */
import type { AvailabilityResponse, HallAvailability } from '@hb/shared';
import type { DbOrTrx } from '../../db/index';
import type { Business, Hall, WorkingHoursRow } from '../../db/types';
import { errors } from '../../lib/errors';
import { toIso } from '../../lib/mappers';
import {
  addMinutes,
  localDayBounds,
  mergeIntervals,
  openIntervalsForDate,
  overlaps,
  type Interval,
} from './local-time';
import { hourlyRateAt, loadPricingData, type PricingData } from '../pricing/engine';

export interface AvailabilityOptions {
  business: Pick<Business, 'id' | 'timezone'>;
  date: string;
  hallId?: string;
  /** Admin view may ask for an inactive hall explicitly; the public view never sees inactive halls. */
  includeInactive: boolean;
  now: Date;
}

const iv = (i: Interval) => ({ starts_at: toIso(i.start), ends_at: toIso(i.end) });

export function hallAvailability(
  timezone: string,
  hall: Hall,
  hours: readonly WorkingHoursRow[],
  busy: readonly Interval[],
  date: string,
  pricing: PricingData,
  now: Date,
): HallAvailability {
  const open = mergeIntervals(openIntervalsForDate(hours, date, timezone));
  const slots: HallAvailability['slots'] = [];
  for (const interval of open) {
    for (
      let start = interval.start;
      addMinutes(start, hall.slot_step_min) <= interval.end;
      start = addMinutes(start, hall.slot_step_min)
    ) {
      const slot = { start, end: addMinutes(start, hall.slot_step_min) };
      slots.push({
        starts_at: toIso(slot.start),
        ends_at: toIso(slot.end),
        available: slot.start >= now && !busy.some((b) => overlaps(b, slot)),
        price_per_hour: hourlyRateAt(timezone, hall, slot.start, pricing),
      });
    }
  }
  return { hall_id: hall.id, open: open.map(iv), busy: busy.map(iv), slots };
}

export async function computeAvailability(
  db: DbOrTrx,
  opts: AvailabilityOptions,
): Promise<AvailabilityResponse> {
  const { business, date } = opts;
  let day: Interval;
  try {
    day = localDayBounds(date, business.timezone);
  } catch {
    throw errors.validation('Некорректная дата');
  }

  let hallQuery = db
    .selectFrom('halls')
    .selectAll()
    .where('business_id', '=', business.id)
    .orderBy('sort_order')
    .orderBy('name')
    .orderBy('id');
  if (opts.hallId) hallQuery = hallQuery.where('id', '=', opts.hallId);
  if (!opts.includeInactive) hallQuery = hallQuery.where('is_active', '=', true);
  const halls = await hallQuery.execute();
  if (opts.hallId && halls.length === 0) throw errors.notFound('Зал не найден');
  if (halls.length === 0) return { date, timezone: business.timezone, halls: [] };

  const hallIds = halls.map((h) => h.id);
  const [hours, bookings, pricing] = await Promise.all([
    db.selectFrom('hall_working_hours').selectAll().where('hall_id', 'in', hallIds).execute(),
    db
      .selectFrom('bookings')
      .select(['hall_id', 'starts_at', 'ends_at'])
      .where('business_id', '=', business.id)
      .where('hall_id', 'in', hallIds)
      .where('status', '<>', 'cancelled')
      .where('starts_at', '<', day.end)
      .where('ends_at', '>', day.start)
      .orderBy('starts_at')
      .execute(),
    loadPricingData(db, business.id),
  ]);

  return {
    date,
    timezone: business.timezone,
    halls: halls.map((hall) =>
      hallAvailability(
        business.timezone,
        hall,
        hours.filter((h) => h.hall_id === hall.id),
        bookings.filter((b) => b.hall_id === hall.id).map((b) => ({ start: b.starts_at, end: b.ends_at })),
        date,
        pricing,
        opts.now,
      ),
    ),
  };
}
