/**
 * Slot rules shared by every booking path (admin, client, series, external): hall active, duration ≥ min and a
 * multiple of the slot step, start on the hall's step grid, in the future, fully inside working hours.
 * Overlaps are NOT checked here — the DB exclusion constraint is the single source of truth (23P01 → 409).
 */
import type { DbOrTrx } from '../../db/index';
import type { Booking, Hall, WorkingHoursRow } from '../../db/types';
import { type AppError, errors } from '../../lib/errors';
import { containingOpenInterval, minutesBetween, slotGridOrigin } from './local-time';

/** One booking spans at most a day (longer stays are a series or several bookings). */
export const MAX_BOOKING_MINUTES = 24 * 60;

export interface HallWithHours {
  hall: Hall;
  hours: WorkingHoursRow[];
}

/** Loads a hall of the business with its working hours; unknown / foreign hall → 404. */
export async function loadHallWithHours(
  db: DbOrTrx,
  businessId: string,
  hallId: string,
): Promise<HallWithHours> {
  const hall = await db
    .selectFrom('halls')
    .selectAll()
    .where('id', '=', hallId)
    .where('business_id', '=', businessId)
    .executeTakeFirst();
  if (!hall) throw errors.notFound('Зал не найден');
  const hours = await db
    .selectFrom('hall_working_hours')
    .selectAll()
    .where('hall_id', '=', hall.id)
    .execute();
  return { hall, hours };
}

export interface SlotCheck {
  timezone: string;
  hall: Hall;
  hours: readonly WorkingHoursRow[];
  start: Date;
  end: Date;
  now: Date;
  /**
   * Current time of the booking being edited. A session that is in progress (started, not ended) may keep its start
   * in the past while being extended, shortened or moved to another hall, as long as it still ends in the future:
   * only time it newly occupies must lie ahead.
   */
  current?: { start: Date; end: Date; hallId: string };
}

/** Returns the first violated rule as an AppError, or null when the slot is acceptable. */
export function slotViolation({
  timezone,
  hall,
  hours,
  start,
  end,
  now,
  current,
}: SlotCheck): AppError | null {
  if (!hall.is_active) return errors.unprocessable('HALL_INACTIVE', 'Зал недоступен для бронирования');
  const minutes = minutesBetween(start, end);
  if (!(minutes > 0)) {
    return errors.unprocessable('INVALID_DURATION', 'Окончание должно быть позже начала');
  }
  if (minutes > MAX_BOOKING_MINUTES) {
    return errors.unprocessable('INVALID_DURATION', 'Бронирование не может быть длиннее суток', {
      max_duration_min: MAX_BOOKING_MINUTES,
    });
  }
  if (minutes < hall.min_duration_min) {
    return errors.unprocessable(
      'INVALID_DURATION',
      `Минимальная длительность — ${hall.min_duration_min} мин`,
      { min_duration_min: hall.min_duration_min },
    );
  }
  if (!Number.isInteger(minutes) || minutes % hall.slot_step_min !== 0) {
    return errors.unprocessable(
      'INVALID_DURATION',
      `Длительность должна быть кратна ${hall.slot_step_min} мин`,
      { slot_step_min: hall.slot_step_min },
    );
  }
  const ongoing =
    current !== undefined &&
    current.start.getTime() === start.getTime() &&
    current.start.getTime() <= now.getTime() &&
    current.end.getTime() > now.getTime() &&
    end.getTime() > now.getTime();
  if (start.getTime() < now.getTime() && !ongoing) {
    return errors.unprocessable('IN_PAST', 'Нельзя забронировать время в прошлом');
  }
  const open = containingOpenInterval(hours, start, end, timezone);
  if (!open) {
    return errors.unprocessable('OUTSIDE_WORKING_HOURS', 'Зал в это время не работает');
  }
  // An unchanged start in the same hall keeps its place even if the grid changed since (step / hours edited): only
  // the end moves. A move to another hall must fit that hall's grid like a new booking.
  if (current !== undefined && current.hallId === hall.id && current.start.getTime() === start.getTime()) {
    return null;
  }
  // Same grid as availability: per local date, from the opening of the day's interval containing the start.
  const offset = minutesBetween(slotGridOrigin(hours, start, timezone) ?? open.start, start);
  if (!Number.isInteger(offset) || offset % hall.slot_step_min !== 0) {
    return errors.unprocessable(
      'INVALID_DURATION',
      `Начало должно совпадать с сеткой зала (шаг ${hall.slot_step_min} мин)`,
      { slot_step_min: hall.slot_step_min },
    );
  }
  return null;
}

export function assertSlot(check: SlotCheck): void {
  const violation = slotViolation(check);
  if (violation) throw violation;
}

/**
 * Future live bookings of the hall that the hall's current settings (hours, step, min duration, activity) no longer
 * admit — reported after such a change so the admin can move or cancel them. A booking already in progress is judged
 * as if being kept (its start may be in the past and off the new grid).
 */
export async function strandedBookings(
  db: DbOrTrx,
  business: { id: string; timezone: string },
  hallId: string,
  now: Date,
): Promise<{ booking: Booking; violation: AppError }[]> {
  const { hall, hours } = await loadHallWithHours(db, business.id, hallId);
  const rows = await db
    .selectFrom('bookings')
    .selectAll()
    .where('business_id', '=', business.id)
    .where('hall_id', '=', hallId)
    .where('status', '<>', 'cancelled')
    .where('ends_at', '>', now)
    .orderBy('starts_at')
    .limit(500)
    .execute();
  const out: { booking: Booking; violation: AppError }[] = [];
  for (const b of rows) {
    const violation = slotViolation({
      timezone: business.timezone,
      hall,
      hours,
      start: b.starts_at,
      end: b.ends_at,
      // Judged at its own start: being in the future is not what changed.
      now: b.starts_at < now ? now : b.starts_at,
      current: { start: b.starts_at, end: b.ends_at, hallId: b.hall_id },
    });
    if (violation) out.push({ booking: b, violation });
  }
  return out;
}
