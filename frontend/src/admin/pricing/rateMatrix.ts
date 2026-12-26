/**
 * Weekly price preview for one hall (UI only — the authoritative price comes from the server quote).
 * Winner per minute mirrors the engine: hall-specific beats general, then higher priority, then lower id.
 */
import { hmToMinutes, type HallDto, type PriceRuleDto } from '@hb/shared';

export function winningRule(
  rules: readonly PriceRuleDto[],
  hallId: string,
  weekday: number,
  minute: number,
): PriceRuleDto | null {
  let best: PriceRuleDto | null = null;
  for (const r of rules) {
    if (r.hall_id !== null && r.hall_id !== hallId) continue;
    if (!r.weekdays.includes(weekday)) continue;
    if (minute < hmToMinutes(r.time_from) || minute >= hmToMinutes(r.time_to)) continue;
    if (!best) {
      best = r;
      continue;
    }
    const spec = (x: PriceRuleDto) => (x.hall_id ? 1 : 0);
    const cmp = spec(r) - spec(best) || r.priority - best.priority || (r.id < best.id ? 1 : -1);
    if (cmp > 0) best = r;
  }
  return best;
}

export interface MatrixCell {
  /** Kopecks/hour; null when the hall is closed at that time. */
  rate: number | null;
  rule: PriceRuleDto | null;
}

/** rows[hourIndex][weekday-1], hours from `fromHour` to `toHour` (exclusive), sampled at :00 of each hour. */
export function rateMatrix(
  hall: Pick<HallDto, 'id' | 'base_price_per_hour' | 'working_hours'>,
  rules: readonly PriceRuleDto[],
): { hours: number[]; rows: MatrixCell[][] } {
  const open = (weekday: number, minute: number) =>
    hall.working_hours.some(
      (w) => w.weekday === weekday && hmToMinutes(w.opens_at) <= minute && minute < hmToMinutes(w.closes_at),
    );
  const openHours = hall.working_hours.flatMap((w) => [
    Math.floor(hmToMinutes(w.opens_at) / 60),
    Math.ceil(hmToMinutes(w.closes_at) / 60),
  ]);
  const fromHour = openHours.length ? Math.min(...openHours) : 9;
  const toHour = openHours.length ? Math.max(...openHours) : 21;
  const hours: number[] = [];
  for (let h = fromHour; h < toHour; h++) hours.push(h);
  const rows = hours.map((h) =>
    [1, 2, 3, 4, 5, 6, 7].map((wd) => {
      const minute = h * 60;
      if (!open(wd, minute)) return { rate: null, rule: null };
      const rule = winningRule(rules, hall.id, wd, minute);
      return { rate: rule ? rule.price_per_hour : hall.base_price_per_hour, rule };
    }),
  );
  return { hours, rows };
}
