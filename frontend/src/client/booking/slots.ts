/**
 * Pure slot-selection logic for the public booking grid (no React).
 *
 * The server returns, per hall and local date, a grid of `slot_step_min` slots covering the open intervals,
 * each flagged `available` (free, inside working hours, not in the past). A booking is a run of consecutive,
 * contiguous available slots whose total length is ≥ the hall's minimum duration.
 *
 * Selection is stored by start instant + slot count (not by index) so it survives availability refetches;
 * `resolveSelection` re-validates it against fresh data and drops it if it is no longer bookable.
 */
import type { AvailabilitySlot, HallAvailability } from '@hb/shared';
import { dayjs } from '../../lib/dayjs';
import { formatRub } from '../../lib/format';

export interface Selection {
  /** UTC ISO start of the first selected slot. */
  start: string;
  /** Number of selected slots (≥ minSlots). */
  count: number;
}

export interface SlotRules {
  /** Slot length in minutes (hall.slot_step_min). */
  stepMin: number;
  /** Minimum booking duration in minutes (hall.min_duration_min). */
  minDurationMin: number;
  /**
   * Slots at index ≥ this one belong to the following night (see `nightContinuation`): they can extend a
   * selection past midnight but never start one. Default: every slot can start.
   */
  startableCount?: number;
}

export type SlotState =
  /** Busy, closed or in the past. */
  | 'unavailable'
  /** Free and a booking of minimum length can start here. */
  | 'startable'
  /** Free, but too little free time follows to start a booking here (can still end a selection). */
  | 'tail'
  /** Part of the current selection. */
  | 'selected';

const ms = (iso: string) => Date.parse(iso);

/** Slots needed for the minimum duration (at least 1). */
export function minSlots(rules: SlotRules): number {
  return Math.max(1, Math.ceil(rules.minDurationMin / rules.stepMin));
}

/** Number of consecutive available slots starting at `from`, each starting exactly where the previous ends. */
export function freeRunLength(slots: readonly AvailabilitySlot[], from: number): number {
  let n = 0;
  for (let i = from; i < slots.length; i++) {
    const slot = slots[i]!;
    if (!slot.available) break;
    if (i > from && ms(slots[i - 1]!.ends_at) !== ms(slot.starts_at)) break;
    n++;
  }
  return n;
}

const startAllowed = (index: number, rules: SlotRules) =>
  rules.startableCount === undefined || index < rules.startableCount;

export function canStartAt(slots: readonly AvailabilitySlot[], index: number, rules: SlotRules): boolean {
  return startAllowed(index, rules) && freeRunLength(slots, index) >= minSlots(rules);
}

/**
 * Slots of the next local day that directly continue `day` past midnight: the contiguous run of available slots
 * starting exactly where the day's last slot ends (hall open until 24:00 and from 00:00), capped at `maxMinutes`.
 * Appended to the day's grid they let a late-evening booking end after midnight, as the server allows.
 */
export function nightContinuation(
  day: readonly AvailabilitySlot[],
  nextDay: readonly AvailabilitySlot[],
  maxMinutes = 6 * 60,
): AvailabilitySlot[] {
  const last = day[day.length - 1];
  if (!last) return [];
  let end = ms(last.ends_at);
  const limit = end + maxMinutes * 60_000;
  const out: AvailabilitySlot[] = [];
  for (const slot of nextDay) {
    if (ms(slot.starts_at) !== end || !slot.available || ms(slot.ends_at) > limit) break;
    out.push(slot);
    end = ms(slot.ends_at);
  }
  return out;
}

export type IgnoredTapReason =
  /** The slot belongs to the next day (after midnight): it can only end a selection. */
  | { kind: 'next-day' }
  /** Too little free time follows; `next` is the slot right after the free run (busy/closed), or null at the end. */
  | { kind: 'too-short'; runEndsAt: string; next: AvailabilitySlot | null };

/**
 * Why a tap on an AVAILABLE slot would not change the selection (so the UI can explain it), or null when the tap
 * does something (starts, extends or clears a selection) or the slot is unavailable.
 */
export function ignoredTapReason(
  slots: readonly AvailabilitySlot[],
  current: Selection | null,
  index: number,
  rules: SlotRules,
): IgnoredTapReason | null {
  const slot = slots[index];
  if (!slot || !slot.available) return null;
  const resolved = resolveSelection(slots, current, rules);
  if (resolved) {
    const offset = index - resolved.index;
    if (offset === 0 || (offset > 0 && offset < resolved.maxCount)) return null;
  }
  if (canStartAt(slots, index, rules)) return null;
  if (!startAllowed(index, rules)) return { kind: 'next-day' };
  const run = freeRunLength(slots, index);
  const lastFree = slots[index + run - 1]!;
  return { kind: 'too-short', runEndsAt: lastFree.ends_at, next: slots[index + run] ?? null };
}

export function indexOfStart(slots: readonly AvailabilitySlot[], start: string): number {
  const t = ms(start);
  return slots.findIndex((s) => ms(s.starts_at) === t);
}

/** Validates a selection against (possibly refreshed) slots; null when it can no longer be booked. */
export function resolveSelection(
  slots: readonly AvailabilitySlot[],
  sel: Selection | null,
  rules: SlotRules,
): (Selection & { index: number; maxCount: number }) | null {
  if (!sel) return null;
  const index = indexOfStart(slots, sel.start);
  if (index < 0 || !startAllowed(index, rules)) return null;
  const maxCount = freeRunLength(slots, index);
  if (sel.count < minSlots(rules) || sel.count > maxCount) return null;
  return { ...sel, index, maxCount };
}

/**
 * Tap on slot `index`:
 * - unavailable slot → no change;
 * - tap on the first selected slot → clears the selection;
 * - tap later in the free run after the selected start → moves the end there (never below the minimum);
 * - otherwise → new selection of minimum length starting here (if a booking can start here), else no change.
 */
export function applySlotClick(
  slots: readonly AvailabilitySlot[],
  current: Selection | null,
  index: number,
  rules: SlotRules,
): Selection | null {
  const slot = slots[index];
  if (!slot || !slot.available) return current;
  const min = minSlots(rules);
  const resolved = resolveSelection(slots, current, rules);
  if (resolved) {
    if (index === resolved.index) return null;
    const offset = index - resolved.index;
    if (offset > 0 && offset < resolved.maxCount) {
      return { start: resolved.start, count: Math.max(min, offset + 1) };
    }
  }
  if (canStartAt(slots, index, rules)) return { start: slot.starts_at, count: min };
  return resolved ? { start: resolved.start, count: resolved.count } : null;
}

/** Duration stepper: change by ±1 slot, clamped to [minimum, free run]. */
export function changeCount(
  slots: readonly AvailabilitySlot[],
  current: Selection,
  delta: number,
  rules: SlotRules,
): Selection {
  const resolved = resolveSelection(slots, current, rules);
  if (!resolved) return current;
  const count = Math.min(resolved.maxCount, Math.max(minSlots(rules), resolved.count + delta));
  return { start: resolved.start, count };
}

/** Visual state of every slot for the given selection. */
export function slotStates(
  slots: readonly AvailabilitySlot[],
  sel: Selection | null,
  rules: SlotRules,
): SlotState[] {
  const resolved = resolveSelection(slots, sel, rules);
  const min = minSlots(rules);
  // Walk backwards so each slot's free-run length is O(1).
  const run = new Array<number>(slots.length).fill(0);
  for (let i = slots.length - 1; i >= 0; i--) {
    const s = slots[i]!;
    if (!s.available) continue;
    const next = slots[i + 1];
    const contiguous = next !== undefined && ms(s.ends_at) === ms(next.starts_at);
    run[i] = 1 + (contiguous ? run[i + 1]! : 0);
  }
  return slots.map((s, i) => {
    if (resolved && i >= resolved.index && i < resolved.index + resolved.count) return 'selected';
    if (!s.available) return 'unavailable';
    return run[i]! >= min && startAllowed(i, rules) ? 'startable' : 'tail';
  });
}

export interface SelectionRange {
  starts_at: string;
  ends_at: string;
  minutes: number;
}

export function selectionRange(
  slots: readonly AvailabilitySlot[],
  sel: Selection | null,
  rules: SlotRules,
): SelectionRange | null {
  const resolved = resolveSelection(slots, sel, rules);
  if (!resolved) return null;
  const first = slots[resolved.index]!;
  const last = slots[resolved.index + resolved.count - 1]!;
  return {
    starts_at: first.starts_at,
    ends_at: last.ends_at,
    minutes: Math.round((ms(last.ends_at) - ms(first.starts_at)) / 60_000),
  };
}

/**
 * Client-side estimate from per-slot hourly rates (before the server quote arrives).
 * The server quote is authoritative: it also applies duration discounts and promo codes.
 */
export function estimatePrice(
  slots: readonly AvailabilitySlot[],
  sel: Selection | null,
  rules: SlotRules,
): number | null {
  const resolved = resolveSelection(slots, sel, rules);
  if (!resolved) return null;
  let total = 0;
  for (let i = resolved.index; i < resolved.index + resolved.count; i++) {
    const s = slots[i]!;
    const minutes = (ms(s.ends_at) - ms(s.starts_at)) / 60_000;
    total += Math.round((s.price_per_hour * minutes) / 60);
  }
  return total;
}

/** Lowest and highest hourly rate among available slots (for "от … ₽/ч" labels); null when nothing is free. */
export function priceRange(slots: readonly AvailabilitySlot[]): { min: number; max: number } | null {
  const prices = slots.filter((s) => s.available).map((s) => s.price_per_hour);
  if (prices.length === 0) return null;
  return { min: Math.min(...prices), max: Math.max(...prices) };
}

/** 90 → "1 ч 30 мин", 60 → "1 ч", 30 → "30 мин". */
export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

/**
 * «1 200–2 000 ₽/ч на сб, 27 дек.»: the price range of the selected day, labelled with that day — tariffs differ by
 * weekday and time, so a bare number next to the hall would read as its price in general. Free slots first; a fully
 * booked day still shows its prices. Null while loading or when the hall is closed that day.
 */
export function hallPriceLabel(availability: HallAvailability | undefined, date: string): string | null {
  if (!availability) return null;
  const range =
    priceRange(availability.slots) ?? priceRange(availability.slots.map((s) => ({ ...s, available: true })));
  if (!range) return null;
  const price =
    range.min === range.max
      ? formatRub(range.min)
      : `${formatRub(range.min).replace(/\s*₽$/, '')}–${formatRub(range.max)}`;
  return `${price}/ч на ${dayjs(date).format('dd, D MMM')}`;
}
