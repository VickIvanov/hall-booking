/**
 * Slot rules shared by every booking path (admin, client, series, external): hall active, duration ≥ min and a
 * multiple of the slot step, start on the hall's step grid, in the future, fully inside working hours.
 * Overlaps are NOT checked here — the DB exclusion constraint is the single source of truth (23P01 → 409).
 */
import type { DbOrTrx } from '../../db/index';
import type { Hall, WorkingHoursRow } from '../../db/types';
import { type AppError, errors } from '../../lib/errors';
import { containingOpenInterval, minutesBetween } from './local-time';

/** One booking spans at most a day (longer stays are a series or several bookings). */
export const MAX_BOOKING_MINUTES = 24 * 60;

export interface HallWithHours {
  hall: Hall;
  hours: WorkingHoursRow[];
}

/** Loads a hall of the business with its working hours; unknown / foreign hall → 404. */
export async function loadHall(db: DbOrTrx, businessId: string, hallId: string): Promise<HallWithHours> {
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
}

/** Returns the first violated rule as an AppError, or null when the slot is acceptable. */
export function slotViolation({ timezone, hall, hours, start, end, now }: SlotCheck): AppError | null {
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
  if (start.getTime() < now.getTime()) {
    return errors.unprocessable('IN_PAST', 'Нельзя забронировать время в прошлом');
  }
  const open = containingOpenInterval(hours, start, end, timezone);
  if (!open) {
    return errors.unprocessable('OUTSIDE_WORKING_HOURS', 'Зал в это время не работает');
  }
  const offset = minutesBetween(open.start, start);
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
