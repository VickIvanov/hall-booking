/**
 * Pricing engine — pure function shared by backend (authoritative price) and frontend (previews).
 *
 * Algorithm (contract):
 * 1. Convert [starts_at, ends_at) to the business timezone (luxon).
 * 2. Split it at every local midnight and every boundary (time_from / time_to) of rules that apply to the hall
 *    (rule.hall_id === hall.id or null) on that local weekday.
 * 3. Price each segment with the winning rule covering it: hall-specific beats general, then higher priority,
 *    then (tie-break) lower id string for determinism. No rule → hall.base_price_per_hour (rule_id = null).
 *    Adjacent segments of the same local day with the same rule/rate are merged into one line
 *    (so a boundary of a rule that does not win never shows up). Lines never cross local midnight.
 * 4. line.amount = round_half_up(price_per_hour * minutes / 60); subtotal = Σ amounts.
 * 5. Duration discount: best (max percent) among discounts applicable to the hall with min_duration_min <= total
 *    minutes; amount = round_half_up(subtotal * percent / 100). Ties: hall-specific, then lower id.
 * 6. Promo (already validated by the caller): percent → round_half_up((subtotal - duration discount) * p / 100),
 *    fixed amount → min(amount, remaining). total = subtotal - discount - promo (never negative).
 * Times in the output are UTC ISO strings ("...Z"). DST-safe: minutes are real elapsed minutes.
 *
 * Rule intervals are wall-clock times of one local day (time_from < time_to, time_to may be "24:00").
 * A night tariff 22:00–06:00 is therefore two rules: 22:00–24:00 and 00:00–06:00 (on the following weekdays).
 */
import { DateTime } from 'luxon';
import type { PriceBreakdown, PriceLine } from './schemas/pricing';
import { hmToMinutes } from './time';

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

/** Longest interval the engine prices (7 days) — protects the quote endpoint from huge loops. */
export const MAX_PRICED_MINUTES = 7 * 24 * 60;

const MINUTE_MS = 60_000;

/** Round half up to an integer (for non-negative kopeck amounts). */
export function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5);
}

/** Exact integer round-half-up of numerator / denominator (non-negative integers, denominator > 0). */
export function divRoundHalfUp(numerator: number, denominator: number): number {
  return Math.floor((2 * numerator + denominator) / (2 * denominator));
}

/** Amount in kopecks for `minutes` at `pricePerHour` kopecks/hour, rounded half-up. */
export function amountFor(pricePerHour: number, minutes: number): number {
  return divRoundHalfUp(pricePerHour * minutes, 60);
}

function toMs(value: string | Date, field: string): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError(`${field}: invalid instant`);
  return ms;
}

function assertZone(timezone: string): void {
  if (!timezone || !DateTime.now().setZone(timezone).isValid)
    throw new RangeError(`Invalid timezone: ${timezone}`);
}

function appliesToHall(hallId: string | null, hall: PricingHall): boolean {
  return hallId === null || hallId === hall.id;
}

const specificity = (x: { hall_id: string | null }) => (x.hall_id !== null ? 1 : 0);
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Negative = a wins. Hall-specific first, then higher priority, then lower id. */
function compareRules(a: PricingRule, b: PricingRule): number {
  return specificity(b) - specificity(a) || b.priority - a.priority || byId(a, b);
}

/** Negative = a wins. Higher percent, then hall-specific, then lower id. */
function compareDiscounts(a: PricingDurationDiscount, b: PricingDurationDiscount): number {
  return b.percent - a.percent || specificity(b) - specificity(a) || byId(a, b);
}

function nextDay(day: DateTime): DateTime {
  return day.plus({ days: 1 }).startOf('day');
}

function minuteOfDay(dt: DateTime): number {
  return dt.hour * 60 + dt.minute;
}

/**
 * Instant (ms) of a wall-clock minute (0..1440) of the local day `day` (a DateTime at local start of day).
 * A wall-clock time that does not exist (DST gap) maps to the transition instant, i.e. the first existing
 * local time after it — luxon would shift it forward by the gap size instead.
 */
function wallClockMs(day: DateTime, minutes: number): number {
  if (minutes >= 1440) return nextDay(day).toMillis();
  const dt = DateTime.fromObject(
    { year: day.year, month: day.month, day: day.day, hour: Math.floor(minutes / 60), minute: minutes % 60 },
    { zone: day.zone },
  );
  if (minuteOfDay(dt) === minutes && dt.day === day.day) return dt.toMillis();
  let t = dt;
  for (let i = 0; i < 24 * 60; i += 1) {
    const prev = t.minus({ minutes: 1 });
    if (prev.day !== day.day || minuteOfDay(prev) < minutes) break;
    t = prev;
  }
  return t.toMillis();
}

interface RuleWindow {
  rule: PricingRule;
  from: number;
  to: number;
}

/** Rules active on the local day as instant windows (windows that vanish, e.g. inside a DST gap, are dropped). */
function dayWindows(day: DateTime, rules: PricingRule[]): RuleWindow[] {
  const windows: RuleWindow[] = [];
  for (const rule of rules) {
    if (!rule.weekdays.includes(day.weekday)) continue;
    const from = wallClockMs(day, hmToMinutes(rule.time_from));
    const to = wallClockMs(day, hmToMinutes(rule.time_to));
    if (to > from) windows.push({ rule, from, to });
  }
  return windows;
}

function winnerAt(windows: RuleWindow[], at: number): PricingRule | null {
  let best: PricingRule | null = null;
  for (const w of windows) {
    if (at >= w.from && at < w.to && (best === null || compareRules(w.rule, best) < 0)) best = w.rule;
  }
  return best;
}

function hallRules(rules: PricingRule[], hall: PricingHall): PricingRule[] {
  return rules.filter((r) => appliesToHall(r.hall_id, hall));
}

interface Segment {
  from: number;
  to: number;
  rule: PricingRule | null;
  rate: number;
}

function toLine(s: Segment): PriceLine {
  const minutes = (s.to - s.from) / MINUTE_MS;
  return {
    starts_at: new Date(s.from).toISOString(),
    ends_at: new Date(s.to).toISOString(),
    minutes,
    price_per_hour: s.rate,
    amount: amountFor(s.rate, minutes),
    rule_id: s.rule?.id ?? null,
    rule_name: s.rule?.name ?? null,
  };
}

/** Price lines for [startMs, endMs): split at local midnight and rule boundaries, merged within a day. */
function priceLines(
  timezone: string,
  hall: PricingHall,
  rules: PricingRule[],
  startMs: number,
  endMs: number,
): PriceLine[] {
  const applicable = hallRules(rules, hall);
  const lines: PriceLine[] = [];
  for (
    let day: DateTime = DateTime.fromMillis(startMs, { zone: timezone }).startOf('day');
    day.toMillis() < endMs;
    day = nextDay(day)
  ) {
    const windows = dayWindows(day, applicable);
    const from = Math.max(day.toMillis(), startMs);
    const to = Math.min(nextDay(day).toMillis(), endMs);
    const cuts = new Set<number>([from, to]);
    for (const w of windows) {
      if (w.from > from && w.from < to) cuts.add(w.from);
      if (w.to > from && w.to < to) cuts.add(w.to);
    }
    const points = [...cuts].sort((a, b) => a - b);
    let current: Segment | null = null;
    for (let i = 0; i < points.length - 1; i += 1) {
      const segFrom = points[i]!;
      const segTo = points[i + 1]!;
      const rule = winnerAt(windows, segFrom);
      const rate = rule ? rule.price_per_hour : hall.base_price_per_hour;
      if (current && current.rule?.id === rule?.id && current.rate === rate) {
        current.to = segTo;
      } else {
        if (current) lines.push(toLine(current));
        current = { from: segFrom, to: segTo, rule, rate };
      }
    }
    if (current) lines.push(toLine(current));
  }
  return lines;
}

/** Best duration discount for the hall and duration (see contract step 5), or null. */
export function bestDurationDiscount(
  discounts: PricingDurationDiscount[],
  hall: PricingHall,
  minutes: number,
): PricingDurationDiscount | null {
  let best: PricingDurationDiscount | null = null;
  for (const d of discounts) {
    if (!appliesToHall(d.hall_id, hall) || d.min_duration_min > minutes) continue;
    if (best === null || compareDiscounts(d, best) < 0) best = d;
  }
  return best;
}

/** Computes the price breakdown. Throws RangeError for invalid input (ends_at <= starts_at, bad timezone). */
export function calculatePrice(input: PriceInput): PriceBreakdown {
  assertZone(input.timezone);
  const startMs = toMs(input.starts_at, 'starts_at');
  const endMs = toMs(input.ends_at, 'ends_at');
  if (endMs <= startMs) throw new RangeError('ends_at must be after starts_at');
  if (startMs % MINUTE_MS !== 0 || endMs % MINUTE_MS !== 0)
    throw new RangeError('starts_at / ends_at must be whole minutes');
  const totalMinutes = (endMs - startMs) / MINUTE_MS;
  if (totalMinutes > MAX_PRICED_MINUTES)
    throw new RangeError(`Duration exceeds ${MAX_PRICED_MINUTES} minutes`);

  const lines = priceLines(input.timezone, input.hall, input.rules, startMs, endMs);
  const subtotal = lines.reduce((sum, l) => sum + l.amount, 0);

  const discount = bestDurationDiscount(input.discounts, input.hall, totalMinutes);
  const discountAmount = discount ? divRoundHalfUp(subtotal * discount.percent, 100) : 0;
  let remaining = subtotal - discountAmount;

  let promo: PriceBreakdown['promo'] = null;
  if (input.promo) {
    const p = input.promo;
    const raw = p.percent != null ? divRoundHalfUp(remaining * p.percent, 100) : Math.max(p.amount ?? 0, 0);
    const amount = Math.min(raw, remaining);
    promo = { id: p.id, code: p.code, percent: p.percent ?? null, amount };
    remaining -= amount;
  }

  return {
    currency: 'RUB',
    lines,
    subtotal,
    duration_discount: discount
      ? {
          id: discount.id,
          percent: discount.percent,
          min_duration_min: discount.min_duration_min,
          amount: discountAmount,
        }
      : null,
    promo,
    total: Math.max(remaining, 0),
  };
}

/**
 * Effective hourly rate at an instant for the hall (used for availability slot prices).
 * Returns the winning rule rate or the base price.
 */
export function rateAt(
  input: Omit<PriceInput, 'starts_at' | 'ends_at' | 'discounts' | 'promo'> & { at: string | Date },
): {
  price_per_hour: number;
  rule_id: string | null;
} {
  assertZone(input.timezone);
  const at = toMs(input.at, 'at');
  const day = DateTime.fromMillis(at, { zone: input.timezone }).startOf('day');
  const rule = winnerAt(dayWindows(day, hallRules(input.rules, input.hall)), at);
  return rule
    ? { price_per_hour: rule.price_per_hour, rule_id: rule.id }
    : { price_per_hour: input.hall.base_price_per_hour, rule_id: null };
}
