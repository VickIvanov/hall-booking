import { Slug, type CreateHallBody } from '@hb/shared';
import { fromWeekSchedule, scheduleHasErrors, type WeekSchedule } from '../lib/workingHours';

export interface DraftHall {
  name: string;
  /** Kopecks per hour. */
  price: number | null;
}

export const POPULAR_TIMEZONES = [
  { value: 'Europe/Kaliningrad', label: 'Калининград (UTC+2)' },
  { value: 'Europe/Moscow', label: 'Москва (UTC+3)' },
  { value: 'Europe/Samara', label: 'Самара (UTC+4)' },
  { value: 'Asia/Yekaterinburg', label: 'Екатеринбург (UTC+5)' },
  { value: 'Asia/Omsk', label: 'Омск (UTC+6)' },
  { value: 'Asia/Novosibirsk', label: 'Новосибирск (UTC+7)' },
  { value: 'Asia/Krasnoyarsk', label: 'Красноярск (UTC+7)' },
  { value: 'Asia/Irkutsk', label: 'Иркутск (UTC+8)' },
  { value: 'Asia/Yakutsk', label: 'Якутск (UTC+9)' },
  { value: 'Asia/Vladivostok', label: 'Владивосток (UTC+10)' },
  { value: 'Asia/Magadan', label: 'Магадан (UTC+11)' },
  { value: 'Asia/Kamchatka', label: 'Камчатка (UTC+12)' },
];

/** Timezone select data: popular Russian zones first, then (if the browser supports it) all IANA zones. */
export function timezoneOptions(current?: string): { value: string; label: string }[] {
  const popular = POPULAR_TIMEZONES;
  const known = new Set(popular.map((t) => t.value));
  let all: string[] = [];
  try {
    all =
      (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ??
      [];
  } catch {
    all = [];
  }
  const rest = all.filter((tz) => !known.has(tz)).map((tz) => ({ value: tz, label: tz }));
  if (current && !known.has(current) && !all.includes(current))
    rest.unshift({ value: current, label: current });
  return [...popular, ...rest];
}

export function validateBusinessStep(name: string, slug: string): { name?: string; slug?: string } {
  const errors: { name?: string; slug?: string } = {};
  if (!name.trim()) errors.name = 'Введите название';
  else if (name.trim().length > 120) errors.name = 'Не длиннее 120 символов';
  if (slug.trim()) {
    const r = Slug.safeParse(slug);
    if (!r.success) errors.slug = r.error.issues[0]?.message ?? 'Неверный адрес';
  }
  return errors;
}

export interface HallRowErrors {
  name?: string;
  price?: string;
}

/** Per-row, per-field errors of the halls step (shown on the matching input). */
export function validateHallsStep(halls: readonly DraftHall[]): HallRowErrors[] {
  const names = halls.map((h) => h.name.trim().toLowerCase());
  return halls.map((h, i) => {
    const errors: HallRowErrors = {};
    if (!h.name.trim()) errors.name = 'Введите название зала';
    else if (names.indexOf(names[i]!) !== i) errors.name = 'Залы с одинаковым названием';
    if (h.price === null) errors.price = 'Укажите цену';
    return errors;
  });
}

export const hallsStepValid = (errors: readonly HallRowErrors[]) => errors.every((e) => !e.name && !e.price);

export function hallBodies(halls: readonly DraftHall[], schedule: WeekSchedule): CreateHallBody[] {
  if (scheduleHasErrors(schedule)) throw new Error('Invalid schedule');
  const working_hours = fromWeekSchedule(schedule);
  return halls.map((h, i) => ({
    name: h.name.trim(),
    base_price_per_hour: h.price ?? 0,
    sort_order: i,
    working_hours,
  }));
}
