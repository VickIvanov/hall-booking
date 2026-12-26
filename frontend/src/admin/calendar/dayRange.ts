import { dayjs } from '../../lib/dayjs';
import { localMinutesToIso } from './layout';

/** [from, to) UTC ISO of a local date in tz (DST-safe: next local midnight). */
export function dayRange(date: string, tz: string): { from: string; to: string } {
  return { from: localMinutesToIso(date, 0, tz), to: localMinutesToIso(date, 1440, tz) };
}

export const toDateString = (d: Date) => dayjs(d).format('YYYY-MM-DD');
export const fromDateString = (s: string) => dayjs(s, 'YYYY-MM-DD').toDate();
export const shiftDate = (s: string, days: number) => dayjs(s).add(days, 'day').format('YYYY-MM-DD');
