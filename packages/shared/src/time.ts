/** Small pure time helpers shared by backend and frontend. Extend here (not ad hoc) when needed. */

/** "HH:MM" (or "HH:MM:SS" from Postgres, or "24:00") → minutes from local midnight. */
export function hmToMinutes(hm: string): number {
  const m = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(hm);
  if (!m) throw new RangeError(`Invalid time: ${hm}`);
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  if (minutes > 24 * 60) throw new RangeError(`Invalid time: ${hm}`);
  return minutes;
}

/** Minutes from local midnight (0..1440) → "HH:MM" (1440 → "24:00"). */
export function minutesToHm(minutes: number): string {
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 24 * 60)
    throw new RangeError(`Invalid minutes: ${minutes}`);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Postgres time "HH:MM:SS" → API "HH:MM" (keeps "24:00"). */
export function pgTimeToHm(value: string): string {
  return value.slice(0, 5);
}

/** Format kopecks as rubles for UI, e.g. 150050 → "1 500,50 ₽" (no decimals when whole). */
export function formatRub(kopecks: number): string {
  const rub = kopecks / 100;
  return new Intl.NumberFormat('ru-RU', {
    style: 'currency',
    currency: 'RUB',
    minimumFractionDigits: Number.isInteger(rub) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(rub);
}
