import { describe, expect, it } from 'vitest';
import { isQuoteStale } from '../api/bookings';
import type { PriceRuleDto, PromoCodeDto } from '@hb/shared';
import { emptyRuleForm, formatWeekdays, formToRuleBody, validateRuleForm } from './ruleForm';
import { rateMatrix, winningRule } from './rateMatrix';
import { emptyPromoForm, promoFormToBody, promoToForm, validateDiscount, validatePromo } from './validators';
import { hall, HALL_A, HALL_B } from '../test/fixtures';

const rule = (over: Partial<PriceRuleDto>): PriceRuleDto => ({
  id: '00000000-0000-4000-8000-000000000001',
  hall_id: null,
  name: null,
  weekdays: [1, 2, 3, 4, 5, 6, 7],
  time_from: '00:00',
  time_to: '24:00',
  price_per_hour: 100_000,
  priority: 0,
  ...over,
});

describe('rule form', () => {
  it('validates days, interval and price', () => {
    expect(validateRuleForm({ ...emptyRuleForm(), price_per_hour: 1 })).toEqual({});
    const e = validateRuleForm({ ...emptyRuleForm(), weekdays: [], time_from: '20:00', time_to: '18:00' });
    expect(e.weekdays).toBeDefined();
    expect(e.time_to).toBe('Конец должен быть позже начала');
    expect(e.price_per_hour).toBe('Укажите цену');
    expect(validateRuleForm({ ...emptyRuleForm(), time_to: '24:00', price_per_hour: 0 })).toEqual({});
  });
  it('builds the API body', () => {
    expect(
      formToRuleBody({
        ...emptyRuleForm(HALL_A),
        name: '  ',
        weekdays: [7, 6],
        price_per_hour: 250_000,
        priority: '',
      }),
    ).toEqual({
      name: null,
      hall_id: HALL_A,
      weekdays: [6, 7],
      time_from: '18:00',
      time_to: '23:00',
      price_per_hour: 250_000,
      priority: 0,
    });
  });
  it('formats weekday sets compactly', () => {
    expect(formatWeekdays([1, 2, 3, 4, 5])).toBe('Пн–Пт');
    expect(formatWeekdays([6, 7])).toBe('Сб, Вс');
    expect(formatWeekdays([1, 3, 4, 5])).toBe('Пн, Ср–Пт');
    expect(formatWeekdays([1, 2, 3, 4, 5, 6, 7])).toBe('Ежедневно');
  });
});

describe('rate matrix (preview)', () => {
  const general = rule({
    id: 'r1',
    weekdays: [1, 2, 3, 4, 5],
    time_from: '18:00',
    time_to: '23:00',
    price_per_hour: 200_000,
  });
  const highPriority = rule({
    id: 'r2',
    weekdays: [5],
    time_from: '20:00',
    time_to: '23:00',
    price_per_hour: 300_000,
    priority: 5,
  });
  const hallSpecific = rule({
    id: 'r3',
    hall_id: HALL_A,
    weekdays: [1],
    time_from: '18:00',
    time_to: '20:00',
    price_per_hour: 250_000,
  });
  const otherHall = rule({ id: 'r4', hall_id: HALL_B, price_per_hour: 999_999, priority: 100 });

  it('hall-specific beats general, then priority; other halls ignored', () => {
    const rules = [general, highPriority, hallSpecific, otherHall];
    expect(winningRule(rules, HALL_A, 1, 18 * 60)?.id).toBe('r3');
    expect(winningRule(rules, HALL_A, 1, 20 * 60)?.id).toBe('r1');
    expect(winningRule(rules, HALL_A, 5, 21 * 60)?.id).toBe('r2');
    expect(winningRule(rules, HALL_A, 6, 21 * 60)).toBeNull();
    expect(winningRule(rules, HALL_A, 1, 23 * 60)).toBeNull();
  });

  it('tie → lower id wins', () => {
    const a = rule({ id: 'b', price_per_hour: 1 });
    const b = rule({ id: 'a', price_per_hour: 2 });
    expect(winningRule([a, b], HALL_A, 1, 600)?.id).toBe('a');
  });

  it('matrix uses base price where no rule and null where closed', () => {
    const h = hall({
      working_hours: [
        { weekday: 1, opens_at: '17:00', closes_at: '22:00' },
        { weekday: 7, opens_at: '10:00', closes_at: '12:00' },
      ],
    });
    const { hours, rows } = rateMatrix(h, [general]);
    expect(hours).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
    const at = (hour: number, wd: number) => rows[hours.indexOf(hour)]![wd - 1]!;
    expect(at(17, 1).rate).toBe(150_000);
    expect(at(18, 1).rate).toBe(200_000);
    expect(at(10, 7).rate).toBe(150_000);
    expect(at(10, 1).rate).toBeNull();
    expect(at(18, 2).rate).toBeNull();
  });
});

describe('discount & promo forms', () => {
  it('validates duration discount', () => {
    expect(validateDiscount({ hall_id: null, hours: 3, percent: 10 })).toEqual({});
    expect(validateDiscount({ hall_id: null, hours: '', percent: 0 })).toEqual({
      hours: 'Больше нуля',
      percent: 'Целое число от 1 до 100',
    });
    expect(validateDiscount({ hall_id: null, hours: 1.5, percent: 10 })).toEqual({});
    expect(validateDiscount({ hall_id: null, hours: 0.333, percent: 10 }).hours).toBeDefined();
  });

  it('validates promo: code format, percent XOR amount, dates', () => {
    expect(validatePromo({ ...emptyPromoForm(), code: 'SUMMER10' })).toEqual({});
    expect(validatePromo({ ...emptyPromoForm(), code: 'с кириллицей' }).code).toBeDefined();
    expect(
      validatePromo({ ...emptyPromoForm(), code: 'X1', kind: 'amount', amount: null }).amount,
    ).toBeDefined();
    expect(
      validatePromo({ ...emptyPromoForm(), code: 'X1', valid_from: '2030-02-01', valid_to: '2030-01-01' })
        .valid_to,
    ).toBeDefined();
  });

  it('promo dates are whole local days in the business timezone (round-trip)', () => {
    const body = promoFormToBody(
      { ...emptyPromoForm(), code: 'win', valid_from: '2030-01-01', valid_to: '2030-01-31', max_uses: 5 },
      'Europe/Moscow',
    );
    expect(body).toMatchObject({
      code: 'WIN',
      percent: 10,
      amount: null,
      valid_from: '2029-12-31T21:00:00.000Z',
      valid_to: '2030-01-31T21:00:00.000Z',
      max_uses: 5,
    });
    const dto: PromoCodeDto = {
      id: 'p',
      code: 'WIN',
      percent: 10,
      amount: null,
      valid_from: body.valid_from ?? null,
      valid_to: body.valid_to ?? null,
      max_uses: 5,
      used_count: 0,
      is_active: true,
    };
    const back = promoToForm(dto, 'Europe/Moscow');
    expect(back.valid_from).toBe('2030-01-01');
    expect(back.valid_to).toBe('2030-01-31');
  });
});

describe('isQuoteStale (calculator / booking forms loading state)', () => {
  const body = { hall_id: 'h', starts_at: '2030-01-01T10:00:00Z', ends_at: '2030-01-01T12:00:00Z' };
  const idle = { isPlaceholderData: false, isFetching: false };

  it('stale while the debounce has not caught up or the request for the new inputs runs', () => {
    expect(isQuoteStale(body, { ...body }, idle)).toBe(false);
    expect(isQuoteStale({ ...body, promo_code: 'X' }, body, idle)).toBe(true); // debounce pending
    expect(isQuoteStale(body, body, { isPlaceholderData: true, isFetching: true })).toBe(true); // old quote shown
    expect(isQuoteStale(body, body, { isPlaceholderData: false, isFetching: true })).toBe(true);
  });

  it('no inputs → nothing to wait for', () => {
    expect(isQuoteStale(null, body, { isPlaceholderData: true, isFetching: true })).toBe(false);
  });
});
