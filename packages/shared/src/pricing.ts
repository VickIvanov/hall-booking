/**
 * Pricing engine — pure function shared by backend (authoritative price) and frontend (previews).
 *
 * Algorithm (contract; implemented by the pricing module owner):
 * 1. Convert [starts_at, ends_at) to the business timezone (luxon).
 * 2. Split it at every local midnight and every boundary (time_from / time_to) of rules that apply to the hall
 *    (rule.hall_id === hall.id or null) on that local weekday.
 * 3. Price each segment with the winning rule covering it: hall-specific beats general, then higher priority,
 *    then (tie-break) lower id string for determinism. No rule → hall.base_price_per_hour (rule_id = null).
 *    Adjacent segments with the same rule/rate may be merged into one line.
 * 4. line.amount = round_half_up(price_per_hour * minutes / 60); subtotal = Σ amounts.
 * 5. Duration discount: best (max percent) among discounts applicable to the hall with min_duration_min <= total
 *    minutes; amount = round_half_up(subtotal * percent / 100).
 * 6. Promo (already validated by the caller): percent → round_half_up((subtotal - duration discount) * p / 100),
 *    fixed amount → min(amount, remaining). total = subtotal - discount - promo (never negative).
 * Times in the output are UTC ISO strings ("...Z"). DST-safe: minutes are real elapsed minutes.
 */
import type { PriceBreakdown } from './schemas/pricing';

export interface PricingHall {
  id: string;
  base_price_per_hour: number;
}

export interface PricingRule {
  id: string;
  /** null = applies to all halls. */
  hall_id: string | null;
  name: string | null;
  /** ISO weekdays 1..7 (local). */
  weekdays: number[];
  /** "HH:MM" local. */
  time_from: string;
  /** "HH:MM" local, may be "24:00". */
  time_to: string;
  price_per_hour: number;
  priority: number;
}

export interface PricingDurationDiscount {
  id: string;
  hall_id: string | null;
  min_duration_min: number;
  percent: number;
}

export interface PricingPromo {
  id: string;
  code: string;
  percent: number | null;
  amount: number | null;
}

export interface PriceInput {
  /** IANA timezone of the business, e.g. "Europe/Moscow". */
  timezone: string;
  hall: PricingHall;
  /** UTC instants (ISO string or Date). ends_at > starts_at. */
  starts_at: string | Date;
  ends_at: string | Date;
  /** All rules of the business (engine filters by hall). */
  rules: PricingRule[];
  /** All duration discounts of the business (engine filters by hall). */
  discounts: PricingDurationDiscount[];
  /** Valid promo to apply, or null. */
  promo?: PricingPromo | null;
}

export type { PriceBreakdown };

/** Computes the price breakdown. Throws RangeError for invalid input (ends_at <= starts_at, bad timezone). */
export function calculatePrice(input: PriceInput): PriceBreakdown {
  void input;
  throw new Error('calculatePrice: not implemented yet');
}

/**
 * Effective hourly rate at a local instant for the hall (used for availability slot prices).
 * Returns the winning rule rate or the base price.
 */
export function rateAt(
  input: Omit<PriceInput, 'starts_at' | 'ends_at' | 'discounts' | 'promo'> & { at: string | Date },
): {
  price_per_hour: number;
  rule_id: string | null;
} {
  void input;
  throw new Error('rateAt: not implemented yet');
}

/** Round half up to an integer (for non-negative kopeck amounts). */
export function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5);
}
