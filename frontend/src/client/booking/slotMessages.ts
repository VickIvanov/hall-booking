/** Texts for the slot grid that depend on the business timezone (kept out of the component file). */
import type { AvailabilitySlot, TimeInterval } from '@hb/shared';
import { formatTime } from '../../lib/format';
import { formatDuration, minSlots, type IgnoredTapReason, type SlotRules } from './slots';

export const overlapsAny = (slot: AvailabilitySlot, busy: readonly TimeInterval[]) =>
  busy.some(
    (b) =>
      Date.parse(b.starts_at) < Date.parse(slot.ends_at) &&
      Date.parse(slot.starts_at) < Date.parse(b.ends_at),
  );

/** Short explanation for a tap that cannot start a booking («С 22:30 нельзя начать — …»). */
export function ignoredTapMessage(
  reason: IgnoredTapReason,
  slot: AvailabilitySlot,
  rules: SlotRules,
  timezone: string,
  busy: readonly TimeInterval[],
): string {
  if (reason.kind === 'next-day')
    return 'Время после полуночи можно выбрать только как окончание — сначала выберите начало до полуночи.';
  const time = formatTime(slot.starts_at, timezone);
  const until = formatTime(reason.runEndsAt, timezone);
  const minimum = formatDuration(minSlots(rules) * rules.stepMin);
  const why =
    reason.next && !reason.next.available
      ? overlapsAny(reason.next, busy)
        ? `с ${until} уже занято`
        : `с ${until} недоступно`
      : `зал закрывается в ${until}`;
  return `С ${time} нельзя начать — минимум ${minimum}, а ${why}. Это время можно выбрать как окончание.`;
}
