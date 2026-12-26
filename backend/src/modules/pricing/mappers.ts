import { pgTimeToHm, type DurationDiscountDto, type PriceRuleDto, type PromoCodeDto } from '@hb/shared';
import type { DurationDiscount, PriceRule, PromoCode } from '../../db/types';
import { toIso } from '../../lib/mappers';

export function toPriceRuleDto(row: PriceRule): PriceRuleDto {
  return {
    id: row.id,
    hall_id: row.hall_id,
    name: row.name,
    weekdays: row.weekdays.map(Number),
    time_from: pgTimeToHm(row.time_from),
    time_to: pgTimeToHm(row.time_to),
    price_per_hour: row.price_per_hour,
    priority: row.priority,
  };
}

export function toDurationDiscountDto(row: DurationDiscount): DurationDiscountDto {
  return {
    id: row.id,
    hall_id: row.hall_id,
    min_duration_min: row.min_duration_min,
    percent: row.percent,
  };
}

export function toPromoCodeDto(row: PromoCode): PromoCodeDto {
  return {
    id: row.id,
    code: row.code,
    percent: row.percent,
    amount: row.amount,
    valid_from: toIso(row.valid_from),
    valid_to: toIso(row.valid_to),
    max_uses: row.max_uses,
    used_count: row.used_count,
    is_active: row.is_active,
  };
}
