import { dayjs } from './dayjs';

export { formatRub } from '@hb/shared';

/** "14:30" in the given IANA timezone. */
export const formatTime = (iso: string, tz: string) => dayjs(iso).tz(tz).format('HH:mm');
/** "пн, 5 января" */
export const formatDate = (iso: string, tz: string) => dayjs(iso).tz(tz).format('dd, D MMMM');
/** "5 января 2026, 14:30" */
export const formatDateTime = (iso: string, tz: string) => dayjs(iso).tz(tz).format('D MMMM YYYY, HH:mm');
/** Local date "YYYY-MM-DD" + "HH:mm" in tz → UTC ISO string. */
export const localToIso = (date: string, time: string, tz: string) =>
  dayjs.tz(`${date} ${time}`, 'YYYY-MM-DD HH:mm', tz).toISOString();
/** Today's local date in tz, "YYYY-MM-DD". */
export const todayIn = (tz: string, now: Date = new Date()) => dayjs(now).tz(tz).format('YYYY-MM-DD');

export const WEEKDAYS_SHORT = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'] as const;
/** ISO weekday 1..7 → «Пн».. */
export const weekdayShort = (isoWeekday: number) => WEEKDAYS_SHORT[isoWeekday - 1] ?? '';
