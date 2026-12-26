/** Slot selection logic shared by the create and move forms (pure core + a hook that loads the day's bookings). */
import { useMemo } from 'react';
import type { BookingDto, HallDto } from '@hb/shared';
import { dayjs } from '../../lib/dayjs';
import { todayIn } from '../../lib/format';
import { useBookings } from '../api/bookings';
import {
  durationOptions,
  isoToLocalMinutes,
  localMinutesToIso,
  openRangesAcrossMidnight,
  startOptions,
  type MinuteRange,
} from './layout';

export interface SlotValue {
  hallId: string | null;
  date: string;
  /** Local minutes from midnight. */
  start: number | null;
  /** null = not chosen yet → the shortest valid duration is used. */
  duration: number | null;
}

export interface SlotOptions {
  hall: HallDto | null;
  starts: number[];
  durations: number[];
  open: MinuteRange[];
  busy: MinuteRange[];
  /** `value` with the duration defaulted to the shortest valid one. */
  value: SlotValue;
  /** Why the slot cannot be booked, or null when it can. */
  problem: string | null;
  loading: boolean;
}

/** "Now" in local minutes relative to `date`: null for future dates, +∞ for past dates. */
export function nowMinutesFor(date: string, tz: string, now: Date): number | null {
  const today = todayIn(tz);
  if (date > today) return null;
  if (date < today) return Infinity;
  const local = dayjs(now).tz(tz);
  return local.hour() * 60 + local.minute();
}

export function computeSlotOptions(args: {
  halls: readonly HallDto[];
  value: SlotValue;
  bookings: readonly BookingDto[];
  tz: string;
  now: Date;
  excludeBookingId?: string;
}): Omit<SlotOptions, 'loading'> {
  const { halls, value, bookings, tz, now, excludeBookingId } = args;
  const hall = halls.find((h) => h.id === value.hallId) ?? null;
  if (!hall) return { hall, starts: [], durations: [], open: [], busy: [], value, problem: 'Выберите зал' };
  // Includes the night after the date (24:00 → next day 00:00) so bookings may end after midnight.
  const open = openRangesAcrossMidnight(hall, value.date);
  const busy: MinuteRange[] = bookings
    .filter((b) => b.hall_id === hall.id && b.id !== excludeBookingId && b.status !== 'cancelled')
    .map((b) => ({
      start: isoToLocalMinutes(b.starts_at, value.date, tz),
      end: isoToLocalMinutes(b.ends_at, value.date, tz),
    }));
  const nowMin = nowMinutesFor(value.date, tz, now);
  const starts = startOptions(open, hall.slot_step_min).filter(
    (s) => s < 1440 && (nowMin === null || s >= nowMin) && durationOptions(hall, s, open, busy).length > 0,
  );
  const durations = value.start === null ? [] : durationOptions(hall, value.start, open, busy);
  const effective = { ...value, duration: value.duration ?? durations[0] ?? null };
  let problem: string | null = null;
  if (!open.some((o) => o.start < 1440)) problem = 'Зал в этот день закрыт';
  else if (starts.length === 0) problem = 'На эту дату нет свободного времени';
  else if (effective.start === null) problem = 'Выберите время начала';
  else if (!starts.includes(effective.start))
    problem = 'Это время недоступно (занято, закрыто или уже прошло)';
  else if (effective.duration === null || !durations.includes(effective.duration))
    problem = 'Выберите доступную длительность';
  return { hall, starts, durations, open, busy, value: effective, problem };
}

export function useSlotOptions(
  bid: string,
  tz: string,
  halls: readonly HallDto[],
  value: SlotValue,
  opts: { excludeBookingId?: string; now: Date },
): SlotOptions {
  // The date plus the following night: bookings after midnight limit durations that cross it.
  const range = useMemo(
    () => ({ from: localMinutesToIso(value.date, 0, tz), to: localMinutesToIso(value.date, 2880, tz) }),
    [value.date, tz],
  );
  const bookings = useBookings(bid, range, false);
  const { excludeBookingId, now } = opts;
  return useMemo(
    () => ({
      ...computeSlotOptions({ halls, value, bookings: bookings.data ?? [], tz, now, excludeBookingId }),
      loading: bookings.isPending,
    }),
    [halls, value, bookings.data, bookings.isPending, excludeBookingId, now, tz],
  );
}
