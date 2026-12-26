/**
 * Glue between the DB and the shared pricing engine (packages/shared/src/pricing.ts) for booking flows:
 * loads the business's rules/discounts, validates and redeems promo codes, computes the authoritative price.
 */
import {
  calculatePrice,
  pgTimeToHm,
  PROMO_PROBLEM_MESSAGE,
  rateAt,
  type PriceBreakdown,
  type PricingDurationDiscount,
  type PricingPromo,
  type PricingRule,
  type PromoProblem,
} from '@hb/shared';
import { sql } from 'kysely';
import type { DbOrTrx, Trx } from '../../db/index';
import type { Hall, PromoCode } from '../../db/types';
import { errors } from '../../lib/errors';

export interface PricingData {
  rules: PricingRule[];
  discounts: PricingDurationDiscount[];
}

export async function loadPricingData(db: DbOrTrx, businessId: string): Promise<PricingData> {
  const [rules, discounts] = await Promise.all([
    db.selectFrom('price_rules').selectAll().where('business_id', '=', businessId).execute(),
    db.selectFrom('duration_discounts').selectAll().where('business_id', '=', businessId).execute(),
  ]);
  return {
    rules: rules.map((r) => ({
      id: r.id,
      hall_id: r.hall_id,
      name: r.name,
      weekdays: r.weekdays.map(Number),
      time_from: pgTimeToHm(r.time_from),
      time_to: pgTimeToHm(r.time_to),
      price_per_hour: r.price_per_hour,
      priority: r.priority,
    })),
    discounts: discounts.map((d) => ({
      id: d.id,
      hall_id: d.hall_id,
      min_duration_min: d.min_duration_min,
      percent: d.percent,
    })),
  };
}

export function toPricingPromo(p: PromoCode): PricingPromo {
  return { id: p.id, code: p.code, percent: p.percent, amount: p.amount };
}

/** Why `promo` cannot be used at `now`, or null when it can (checked in this order). */
export function promoProblem(promo: PromoCode | undefined, now: Date): PromoProblem | null {
  if (!promo) return 'not_found';
  if (!promo.is_active) return 'inactive';
  if (promo.valid_from && promo.valid_from > now) return 'not_yet_valid';
  if (promo.valid_to && promo.valid_to <= now) return 'expired';
  if (promo.max_uses !== null && promo.used_count >= promo.max_uses) return 'exhausted';
  return null;
}

/** 422 PROMO_INVALID with a specific message and a stable details.reason. */
export const promoInvalid = (reason: PromoProblem) =>
  errors.unprocessable('PROMO_INVALID', PROMO_PROBLEM_MESSAGE[reason], { reason });

/** A promo code usable right now (active, inside its validity window, uses left) or 422 PROMO_INVALID. */
export async function findValidPromo(
  db: DbOrTrx,
  businessId: string,
  code: string,
  now: Date,
): Promise<PromoCode> {
  const promo = await db
    .selectFrom('promo_codes')
    .selectAll()
    .where('business_id', '=', businessId)
    .where(sql<string>`upper(code)`, '=', code.trim().toUpperCase())
    .executeTakeFirst();
  const problem = promoProblem(promo, now);
  if (problem) throw promoInvalid(problem);
  return promo!;
}

/** Atomically consumes one use of the promo (race-safe against max_uses) inside the booking transaction. */
export async function redeemPromo(trx: Trx, promo: PromoCode): Promise<void> {
  const res = await trx
    .updateTable('promo_codes')
    .set((eb) => ({ used_count: eb('used_count', '+', 1) }))
    .where('id', '=', promo.id)
    .where('business_id', '=', promo.business_id)
    .where((eb) => eb.or([eb('max_uses', 'is', null), eb('used_count', '<', eb.ref('max_uses'))]))
    .executeTakeFirst();
  // Lost the race for the last use (the code was usable when it was read).
  if (Number(res.numUpdatedRows) !== 1) throw promoInvalid('exhausted');
}

export function priceFor(
  timezone: string,
  hall: Pick<Hall, 'id' | 'base_price_per_hour'>,
  start: Date,
  end: Date,
  data: PricingData,
  promo: PricingPromo | null,
): PriceBreakdown {
  return calculatePrice({
    timezone,
    hall: { id: hall.id, base_price_per_hour: hall.base_price_per_hour },
    starts_at: start,
    ends_at: end,
    rules: data.rules,
    discounts: data.discounts,
    promo,
  });
}

export function hourlyRateAt(
  timezone: string,
  hall: Pick<Hall, 'id' | 'base_price_per_hour'>,
  at: Date,
  data: PricingData,
): number {
  return rateAt({
    timezone,
    hall: { id: hall.id, base_price_per_hour: hall.base_price_per_hour },
    rules: data.rules,
    at,
  }).price_per_hour;
}
