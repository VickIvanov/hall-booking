import { PromoCodeString, type CreatePromoCodeBody, type PromoCodeDto } from '@hb/shared';
import { dayjs } from '../../lib/dayjs';
import { localMinutesToIso } from '../calendar/layout';

export interface DiscountForm {
  hall_id: string | null;
  hours: number | '';
  percent: number | '';
}

export function validateDiscount(v: DiscountForm): { hours?: string; percent?: string } {
  const e: { hours?: string; percent?: string } = {};
  if (v.hours === '' || v.hours <= 0) e.hours = 'Больше нуля';
  else if (!Number.isInteger(Math.round(v.hours * 60 * 1000) / 1000)) e.hours = 'С точностью до минуты';
  if (v.percent === '' || !Number.isInteger(v.percent) || v.percent < 1 || v.percent > 100)
    e.percent = 'Целое число от 1 до 100';
  return e;
}

export interface PromoForm {
  code: string;
  kind: 'percent' | 'amount';
  percent: number | '';
  /** Kopecks. */
  amount: number | null;
  /** Local dates "YYYY-MM-DD" (inclusive), business timezone. */
  valid_from: string | null;
  valid_to: string | null;
  max_uses: number | '';
  is_active: boolean;
}

export function emptyPromoForm(): PromoForm {
  return {
    code: '',
    kind: 'percent',
    percent: 10,
    amount: null,
    valid_from: null,
    valid_to: null,
    max_uses: '',
    is_active: true,
  };
}

export function promoToForm(p: PromoCodeDto, tz: string): PromoForm {
  return {
    code: p.code,
    kind: p.percent !== null ? 'percent' : 'amount',
    percent: p.percent ?? '',
    amount: p.amount,
    valid_from: p.valid_from ? dayjs(p.valid_from).tz(tz).format('YYYY-MM-DD') : null,
    // valid_to is stored as the exclusive end (next local midnight) → show the last included day.
    valid_to: p.valid_to ? dayjs(p.valid_to).tz(tz).subtract(1, 'minute').format('YYYY-MM-DD') : null,
    max_uses: p.max_uses ?? '',
    is_active: p.is_active,
  };
}

export function validatePromo(v: PromoForm): Partial<Record<keyof PromoForm, string>> {
  const e: Partial<Record<keyof PromoForm, string>> = {};
  const code = PromoCodeString.safeParse(v.code);
  if (!code.success) e.code = code.error.issues[0]?.message ?? 'Неверный код';
  if (v.kind === 'percent') {
    if (v.percent === '' || !Number.isInteger(v.percent) || v.percent < 1 || v.percent > 100)
      e.percent = 'Целое число от 1 до 100';
  } else if (v.amount === null || v.amount <= 0) e.amount = 'Укажите сумму скидки';
  if (v.valid_from && v.valid_to && v.valid_to < v.valid_from) e.valid_to = 'Окончание раньше начала';
  if (v.max_uses !== '' && (!Number.isInteger(v.max_uses) || v.max_uses < 1)) e.max_uses = 'Целое число от 1';
  return e;
}

export function promoFormToBody(v: PromoForm, tz: string): CreatePromoCodeBody {
  return {
    code: v.code.trim().toUpperCase(),
    percent: v.kind === 'percent' ? Number(v.percent) : null,
    amount: v.kind === 'amount' ? v.amount : null,
    valid_from: v.valid_from ? localMinutesToIso(v.valid_from, 0, tz) : null,
    valid_to: v.valid_to ? localMinutesToIso(v.valid_to, 1440, tz) : null,
    max_uses: v.max_uses === '' ? null : v.max_uses,
    is_active: v.is_active,
  };
}
