import { useMemo, useState } from 'react';
import { Box, Group, Stack, Text, UnstyledButton } from '@mantine/core';
import type { AvailabilitySlot, TimeInterval } from '@hb/shared';
import { dayjs } from '../../lib/dayjs';
import { formatRub, formatTime } from '../../lib/format';
import { ignoredTapMessage, overlapsAny } from './slotMessages';
import {
  ignoredTapReason,
  resolveSelection,
  slotStates,
  type Selection,
  type SlotRules,
  type SlotState,
} from './slots';
import classes from './booking.module.css';

interface SlotGridProps {
  slots: readonly AvailabilitySlot[];
  rules: SlotRules;
  selection: Selection | null;
  timezone: string;
  /** Busy intervals: unavailable slots overlapping them read «занято», others (past/closed) «недоступно». */
  busy?: readonly TimeInterval[];
  /** Index of the first slot of the following night (after midnight), when the grid continues into it. */
  nightFrom?: number;
  onSlotClick(index: number): void;
}

const PARTS = [
  { title: 'Утро', until: 12 },
  { title: 'День', until: 18 },
  { title: 'Вечер', until: 24 },
] as const;

const STATE_LABEL: Record<SlotState, string> = {
  startable: 'свободно',
  tail: 'свободно, только как окончание',
  selected: 'выбрано',
  unavailable: 'недоступно',
};

/** Availability grid of one hall for one day: tap a start, tap again later to extend. */
export function SlotGrid({
  slots,
  rules,
  selection,
  timezone,
  busy = [],
  nightFrom,
  onSlotClick,
}: SlotGridProps) {
  const states = useMemo(() => slotStates(slots, selection, rules), [slots, selection, rules]);
  const resolved = resolveSelection(slots, selection, rules);
  const [notice, setNotice] = useState<string | null>(null);

  const groups = useMemo(() => {
    const result = PARTS.map((p) => ({ title: p.title, indexes: [] as number[] }));
    const night = { title: 'После полуночи (следующий день)', indexes: [] as number[] };
    slots.forEach((s, i) => {
      if (nightFrom !== undefined && i >= nightFrom) {
        night.indexes.push(i);
        return;
      }
      const hour = dayjs(s.starts_at).tz(timezone).hour();
      const part = PARTS.findIndex((p) => hour < p.until);
      result[part === -1 ? PARTS.length - 1 : part]!.indexes.push(i);
    });
    return [...result, night].filter((g) => g.indexes.length > 0);
  }, [slots, timezone, nightFrom]);

  const click = (i: number) => {
    const reason = ignoredTapReason(slots, selection, i, rules);
    setNotice(reason ? ignoredTapMessage(reason, slots[i]!, rules, timezone, busy) : null);
    onSlotClick(i);
  };

  return (
    <Stack gap="md">
      {groups.map((group) => (
        <Box key={group.title}>
          <Text size="sm" c="dimmed" fw={500} mb={6}>
            {group.title}
          </Text>
          <div className={classes.grid}>
            {group.indexes.map((i) => {
              const slot = slots[i]!;
              const state = states[i]!;
              const time = formatTime(slot.starts_at, timezone);
              const unavailableLabel = overlapsAny(slot, busy) ? 'занято' : 'недоступно';
              const stateLabel = state === 'unavailable' ? unavailableLabel : STATE_LABEL[state];
              const isEdge =
                resolved !== null && (i === resolved.index || i === resolved.index + resolved.count - 1);
              return (
                <UnstyledButton
                  key={slot.starts_at}
                  className={classes.slot}
                  data-state={state}
                  data-edge={isEdge || undefined}
                  data-testid={`slot-${time}`}
                  disabled={state === 'unavailable'}
                  aria-pressed={state === 'selected'}
                  aria-label={`${time}, ${stateLabel}, ${formatRub(slot.price_per_hour)} в час`}
                  onClick={() => click(i)}
                >
                  <div className={classes.slotTime}>{time}</div>
                  <div className={classes.slotPrice}>
                    {state === 'unavailable' ? unavailableLabel : formatRub(slot.price_per_hour)}
                  </div>
                </UnstyledButton>
              );
            })}
          </div>
        </Box>
      ))}
      {notice && (
        <Text size="sm" c="orange.8" role="status" data-testid="slot-notice">
          {notice}
        </Text>
      )}
      <Group gap="md" wrap="wrap">
        <LegendItem kind="free" label="Свободно" />
        {states.includes('tail') && <LegendItem kind="tail" label="Только окончание" />}
        <LegendItem kind="selected" label="Выбрано" />
        <LegendItem kind="unavailable" label="Занято / недоступно" />
        <Text size="xs" c="dimmed">
          Цена указана за час
        </Text>
      </Group>
    </Stack>
  );
}

function LegendItem({ kind, label }: { kind: string; label: string }) {
  return (
    <Group gap={6} wrap="nowrap">
      <span className={classes.legendSwatch} data-kind={kind} />
      <Text size="xs" c="dimmed">
        {label}
      </Text>
    </Group>
  );
}
