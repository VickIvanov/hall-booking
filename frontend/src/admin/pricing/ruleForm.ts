import { hmToMinutes, type CreatePriceRuleBody, type PriceRuleDto } from '@hb/shared';
import { weekdayShort } from '../../lib/format';

export interface RuleFormValues {
  name: string;
  /** null = all halls. */
  hall_id: string | null;
  weekdays: number[];
  time_from: string;
  time_to: string;
  price_per_hour: number | null;
  priority: number | '';
}

export function emptyRuleForm(hallId: string | null = null): RuleFormValues {
  return {
    name: '',
    hall_id: hallId,
    weekdays: [1, 2, 3, 4, 5],
    time_from: '18:00',
    time_to: '23:00',
    price_per_hour: null,
    priority: 0,
  };
}

export function ruleToForm(r: PriceRuleDto): RuleFormValues {
  return {
    name: r.name ?? '',
    hall_id: r.hall_id,
    weekdays: [...r.weekdays],
    time_from: r.time_from,
    time_to: r.time_to,
    price_per_hour: r.price_per_hour,
    priority: r.priority,
  };
}

export function validateRuleForm(v: RuleFormValues): Partial<Record<keyof RuleFormValues, string>> {
  const e: Partial<Record<keyof RuleFormValues, string>> = {};
  if (v.weekdays.length === 0) e.weekdays = 'Выберите хотя бы один день';
  if (hmToMinutes(v.time_to) <= hmToMinutes(v.time_from)) e.time_to = 'Конец должен быть позже начала';
  if (v.price_per_hour === null) e.price_per_hour = 'Укажите цену';
  if (v.name.length > 120) e.name = 'Не длиннее 120 символов';
  return e;
}

export function formToRuleBody(v: RuleFormValues): CreatePriceRuleBody {
  return {
    name: v.name.trim() || null,
    hall_id: v.hall_id,
    weekdays: [...v.weekdays].sort((a, b) => a - b),
    time_from: v.time_from,
    time_to: v.time_to,
    price_per_hour: v.price_per_hour ?? 0,
    priority: v.priority === '' ? 0 : v.priority,
  };
}

/** «Пн–Пт», «Сб, Вс», «Ежедневно», «Пн, Ср–Пт». */
export function formatWeekdays(days: readonly number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  if (sorted.length === 7) return 'Ежедневно';
  const parts: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    const a = sorted[i]!;
    const b = sorted[j]!;
    if (j - i >= 2) parts.push(`${weekdayShort(a)}–${weekdayShort(b)}`);
    else for (let k = i; k <= j; k++) parts.push(weekdayShort(sorted[k]!));
    i = j + 1;
  }
  return parts.join(', ');
}
