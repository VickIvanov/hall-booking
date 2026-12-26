import { z } from 'zod';
import {
  IsoDateTime,
  LocalTime,
  LocalTimeEnd,
  MAX_PRICE_PER_HOUR,
  Money,
  Percent,
  PriceInput,
  Uuid,
  Weekday,
} from './common';

// ── Price rules: /api/v1/businesses/:bid/price-rules[/:id]
// Hall-specific rule beats a general (hall_id = null) one; then higher priority wins.
export const PriceRuleDto = z.object({
  id: Uuid,
  hall_id: Uuid.nullable(),
  name: z.string().nullable(),
  weekdays: z.array(Weekday).min(1),
  time_from: LocalTime,
  time_to: LocalTimeEnd,
  price_per_hour: Money,
  priority: z.number().int(),
});
export type PriceRuleDto = z.infer<typeof PriceRuleDto>;
export const PriceRuleListQuery = z.object({ hall_id: Uuid.optional() });
export const PriceRuleListResponse = z.object({ items: z.array(PriceRuleDto) });
export type PriceRuleListResponse = z.infer<typeof PriceRuleListResponse>;

const priceRuleFields = {
  hall_id: Uuid.nullable().default(null),
  name: z.string().trim().max(120).nullable().optional(),
  weekdays: z
    .array(Weekday)
    .min(1)
    .transform((w) => [...new Set(w)].sort((a, b) => a - b)),
  time_from: LocalTime,
  time_to: LocalTimeEnd,
  price_per_hour: PriceInput,
  priority: z.number().int().default(0),
};
/** An empty interval (00:00–24:00 is a whole day, not empty). */
const sameTimeOfDay = (from: string, to: string) => from === to;

/**
 * time_to < time_from is a night tariff crossing midnight: e.g. 22:00–02:00 on Friday covers Fri 22:00–24:00 and
 * Sat 00:00–02:00 (weekdays name the day the interval STARTS on).
 */
export const CreatePriceRuleBody = z
  .object(priceRuleFields)
  .refine((r) => !sameTimeOfDay(r.time_from, r.time_to), {
    message: 'Начало и конец интервала совпадают (ночной тариф задайте, например, как 22:00–02:00)',
    path: ['time_to'],
  });
export type CreatePriceRuleBody = z.input<typeof CreatePriceRuleBody>;
// PATCH: partial; server re-validates time_to ≠ time_from after merge (→ 400 VALIDATION_ERROR)
export const UpdatePriceRuleBody = z
  .object({
    hall_id: Uuid.nullable(),
    name: z.string().trim().max(120).nullable(),
    weekdays: priceRuleFields.weekdays,
    time_from: LocalTime,
    time_to: LocalTimeEnd,
    price_per_hour: PriceInput,
    priority: z.number().int(),
  })
  .partial();
export type UpdatePriceRuleBody = z.input<typeof UpdatePriceRuleBody>;

// ── Duration discounts: /api/v1/businesses/:bid/duration-discounts[/:id]
// The best applicable one (max percent among those with min_duration_min <= duration, hall-specific or general).
export const DurationDiscountDto = z.object({
  id: Uuid,
  hall_id: Uuid.nullable(),
  min_duration_min: z.number().int().positive(),
  percent: Percent,
});
export type DurationDiscountDto = z.infer<typeof DurationDiscountDto>;
export const DurationDiscountListResponse = z.object({ items: z.array(DurationDiscountDto) });
export type DurationDiscountListResponse = z.infer<typeof DurationDiscountListResponse>;
export const CreateDurationDiscountBody = z.object({
  hall_id: Uuid.nullable().default(null),
  min_duration_min: z
    .number()
    .int()
    .positive()
    .max(1440 * 7),
  percent: Percent,
});
export type CreateDurationDiscountBody = z.input<typeof CreateDurationDiscountBody>;
export const UpdateDurationDiscountBody = z
  .object({ hall_id: Uuid.nullable(), min_duration_min: z.number().int().positive(), percent: Percent })
  .partial();
export type UpdateDurationDiscountBody = z.input<typeof UpdateDurationDiscountBody>;

// ── Promo codes: /api/v1/businesses/:bid/promo-codes[/:id]
export const PromoCodeString = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{2,32}$/, 'Латиница, цифры, _ и -, от 2 до 32 символов');
export const PromoCodeDto = z.object({
  id: Uuid,
  code: z.string(),
  percent: Percent.nullable(),
  /** Fixed discount in kopecks. Exactly one of percent / amount is set. */
  amount: Money.nullable(),
  valid_from: IsoDateTime.nullable(),
  valid_to: IsoDateTime.nullable(),
  max_uses: z.number().int().positive().nullable(),
  used_count: z.number().int(),
  is_active: z.boolean(),
});
export type PromoCodeDto = z.infer<typeof PromoCodeDto>;
export const PromoCodeListResponse = z.object({ items: z.array(PromoCodeDto) });
export type PromoCodeListResponse = z.infer<typeof PromoCodeListResponse>;
const promoFields = z.object({
  code: PromoCodeString,
  percent: Percent.nullable().optional(),
  amount: z.number().int().positive().max(MAX_PRICE_PER_HOUR).nullable().optional(),
  valid_from: IsoDateTime.nullable().optional(),
  valid_to: IsoDateTime.nullable().optional(),
  max_uses: z.number().int().positive().nullable().optional(),
  is_active: z.boolean().optional(),
});
export const CreatePromoCodeBody = promoFields.refine((p) => (p.percent == null) !== (p.amount == null), {
  message: 'Укажите либо процент, либо сумму скидки',
  path: ['percent'],
});
export type CreatePromoCodeBody = z.input<typeof CreatePromoCodeBody>;
// PATCH: partial; server re-checks percent XOR amount after merge. Duplicate code → 409 CONFLICT.
export const UpdatePromoCodeBody = promoFields.partial();
export type UpdatePromoCodeBody = z.input<typeof UpdatePromoCodeBody>;

// ── Price breakdown (output of the pricing engine; stored in bookings.price_breakdown)
export const PriceLine = z.object({
  /** Segment boundaries (UTC ISO). Segments split at rule boundaries and local midnight. */
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  minutes: z.number().int().positive(),
  price_per_hour: Money,
  /** round_half_up(price_per_hour * minutes / 60) */
  amount: Money,
  /** null = hall base price. */
  rule_id: Uuid.nullable(),
  rule_name: z.string().nullable(),
});
export type PriceLine = z.infer<typeof PriceLine>;

export const PriceBreakdown = z.object({
  currency: z.literal('RUB'),
  lines: z.array(PriceLine),
  /** Σ lines.amount */
  subtotal: Money,
  duration_discount: z
    .object({
      id: Uuid,
      percent: Percent,
      min_duration_min: z.number().int(),
      /** Discount amount in kopecks (round half-up of subtotal * percent / 100). */
      amount: Money,
    })
    .nullable(),
  promo: z
    .object({
      id: Uuid,
      code: z.string(),
      percent: Percent.nullable(),
      /** Discount amount actually applied in kopecks (never makes total negative). */
      amount: Money,
      /**
       * Fixed-amount promo only: the code's face value in kopecks (amount may be less — capped by the price). A move
       * or extension re-applies the face value to the new price. Absent in percent promos and older breakdowns.
       */
      face_amount: Money.optional(),
    })
    .nullable(),
  total: Money,
});
export type PriceBreakdown = z.infer<typeof PriceBreakdown>;

// POST /api/v1/public/:slug/quote  and  POST /api/v1/businesses/:bid/quote
// Prices a hypothetical booking. Does NOT check availability; does check the hall exists (404).
export const QuoteBody = z.object({
  hall_id: Uuid,
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  promo_code: z.string().trim().max(32).optional(),
});
export type QuoteBody = z.input<typeof QuoteBody>;
/**
 * Why a promo code cannot be applied — stable machine codes (the HTTP error stays 422 PROMO_INVALID with
 * details.reason; a quote carries the reason in promo_error_reason). Messages: PROMO_PROBLEM_MESSAGE.
 */
export const PromoProblem = z.enum(['not_found', 'inactive', 'not_yet_valid', 'expired', 'exhausted']);
export type PromoProblem = z.infer<typeof PromoProblem>;
export const PROMO_PROBLEM_MESSAGE: Record<PromoProblem, string> = {
  not_found: 'Промокод не найден',
  inactive: 'Промокод отключён',
  not_yet_valid: 'Промокод ещё не действует',
  expired: 'Срок действия промокода истёк',
  exhausted: 'Лимит использований промокода исчерпан',
};

export const QuoteResponse = z.object({
  hall_id: Uuid,
  starts_at: IsoDateTime,
  ends_at: IsoDateTime,
  duration_min: z.number().int(),
  breakdown: PriceBreakdown,
  total: Money,
  /** Set when a promo code was given but is not applicable (price is then computed without it). */
  promo_error: z.string().nullable(),
  /** Machine reason of promo_error (null when there is none). */
  promo_error_reason: PromoProblem.nullable(),
});
export type QuoteResponse = z.infer<typeof QuoteResponse>;
