import { useMemo } from 'react';
import { Select, SimpleGrid, Text } from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { minutesToHm, type HallDto } from '@hb/shared';
import { fromDateString, toDateString } from './dayRange';
import { durationOptions, formatDuration } from './layout';
import type { SlotOptions, SlotValue } from './slotOptions';

const label = (m: number) => minutesToHm(m >= 1440 ? m - 1440 : m);

export function SlotPicker({
  halls,
  value,
  onChange,
  options,
  minDate,
}: {
  halls: readonly HallDto[];
  value: SlotValue;
  onChange: (next: SlotValue) => void;
  options: SlotOptions;
  minDate?: Date;
}) {
  const startData = useMemo(() => {
    const list = options.starts.map((s) => ({ value: String(s), label: label(s) }));
    if (value.start !== null && !options.starts.includes(value.start))
      list.unshift({
        value: String(value.start),
        label: `${label(value.start)} — ${options.startProblem?.short ?? 'недоступно'}`,
      });
    return list;
  }, [options.starts, options.startProblem, value.start]);
  const awaitingStart = value.start === null && options.starts.length > 0;
  const durationData = useMemo(() => {
    const list = options.durations.map((d) => ({
      value: String(d),
      label: `${formatDuration(d)} (до ${label((value.start ?? 0) + d)}${(value.start ?? 0) + d > 1440 ? ' след. дня' : ''})`,
    }));
    if (value.duration !== null && !options.durations.includes(value.duration))
      list.unshift({
        value: String(value.duration),
        label: `${formatDuration(value.duration)} — недоступно`,
      });
    return list;
  }, [options.durations, value.duration, value.start]);

  return (
    <>
      <Select
        label="Зал"
        data={halls.map((h) => ({ value: h.id, label: h.name }))}
        value={value.hallId}
        onChange={(v) => onChange({ ...value, hallId: v })}
        allowDeselect={false}
        searchable
        required
      />
      <DatePickerInput
        label="Дата"
        value={fromDateString(value.date)}
        onChange={(d) => d && onChange({ ...value, date: toDateString(d) })}
        valueFormat="dd, D MMMM YYYY"
        minDate={minDate}
        required
      />
      {/* Stacked on phones so option text («18:00 — занято») is never clipped. */}
      <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm" data-testid="slot-time-fields">
        <Select
          label="Начало"
          data={startData}
          value={value.start === null ? null : String(value.start)}
          onChange={(v) => {
            const start = v === null ? null : Number(v);
            // Keep the chosen duration when still possible, otherwise pick the shortest valid one.
            const durations =
              start === null || !options.hall
                ? []
                : durationOptions(options.hall, start, options.open, options.busy);
            const duration =
              value.duration !== null && durations.includes(value.duration)
                ? value.duration
                : (durations[0] ?? null);
            onChange({ ...value, start, duration });
          }}
          allowDeselect={false}
          searchable
          nothingFoundMessage="Нет свободного времени"
          required
        />
        <Select
          label="Длительность"
          data={durationData}
          value={value.duration === null ? null : String(value.duration)}
          onChange={(v) => onChange({ ...value, duration: v === null ? null : Number(v) })}
          allowDeselect={false}
          disabled={value.start === null}
          required
        />
      </SimpleGrid>
      {options.problem && !options.loading && value.hallId && (
        // A fresh form with nothing chosen yet is a hint, not a warning.
        <Text
          size="sm"
          c={awaitingStart ? 'dimmed' : 'orange.8'}
          data-testid="slot-problem"
          data-severity={awaitingStart ? 'hint' : 'warning'}
        >
          {options.problem}
        </Text>
      )}
    </>
  );
}
