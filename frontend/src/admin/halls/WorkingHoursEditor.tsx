import { ActionIcon, Button, Group, Paper, Select, Stack, Switch, Text, Tooltip } from '@mantine/core';
import { IconCopy, IconPlus, IconTrash } from '@tabler/icons-react';
import { weekdayShort } from '../../lib/format';
import {
  presetSchedule,
  SCHEDULE_PRESETS,
  timeOptions,
  validateDay,
  type TimeRange,
  type WeekSchedule,
} from '../lib/workingHours';

const OPEN_OPTIONS = timeOptions(15);
const CLOSE_OPTIONS = timeOptions(15, { includeEnd: true }).slice(1);
const WEEKDAY_NAMES = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];

function nextRange(day: readonly TimeRange[]): TimeRange {
  const last = day[day.length - 1];
  if (!last) return { opens_at: '09:00', closes_at: '23:00' };
  // Suggest an interval right after the last one (lunch-break style schedules).
  const [h] = last.closes_at.split(':').map(Number);
  const start = Math.min(23, (h ?? 0) + 1);
  return {
    opens_at: `${String(start).padStart(2, '0')}:00`,
    closes_at: start >= 23 ? '24:00' : `${String(Math.min(24, start + 2)).padStart(2, '0')}:00`,
  };
}

/** Weekly schedule editor: per weekday on/off and several open intervals; presets for the common cases. */
export function WorkingHoursEditor({
  value,
  onChange,
  showPresets = true,
}: {
  value: WeekSchedule;
  onChange: (next: WeekSchedule) => void;
  showPresets?: boolean;
}) {
  const setDay = (idx: number, day: TimeRange[]) => onChange(value.map((d, i) => (i === idx ? day : d)));

  return (
    <Stack gap="sm">
      {showPresets && (
        <Group gap="xs" wrap="wrap">
          <Text size="sm" c="dimmed">
            Быстро заполнить:
          </Text>
          {SCHEDULE_PRESETS.map((p) => (
            <Button
              key={p.id}
              size="compact-sm"
              variant="light"
              onClick={() => onChange(presetSchedule(p.id))}
              title={p.description}
            >
              {p.label}
            </Button>
          ))}
        </Group>
      )}
      {value.map((day, idx) => {
        const errors = validateDay(day);
        const isOpen = day.length > 0;
        return (
          <Paper key={idx} withBorder p="sm" data-testid={`weekday-${idx + 1}`}>
            {/* Day toggle and day actions share the header line; intervals go below so a row never needs more
                than ~280px (phones) — side by side they pushed «+» / «копировать» out of the card. */}
            <Group justify="space-between" wrap="nowrap" gap="xs" data-testid={`weekday-${idx + 1}-header`}>
              <Switch
                checked={isOpen}
                onChange={(e) => setDay(idx, e.currentTarget.checked ? [nextRange([])] : [])}
                label={
                  <Text fw={500} size="sm">
                    {WEEKDAY_NAMES[idx]}
                  </Text>
                }
                aria-label={`${WEEKDAY_NAMES[idx]}: открыт`}
              />
              <Group gap={4} wrap="nowrap">
                {!isOpen && (
                  <Text size="sm" c="dimmed" mr={4}>
                    Выходной
                  </Text>
                )}
                <Tooltip label="Добавить интервал (например, после перерыва)">
                  <ActionIcon
                    variant="subtle"
                    onClick={() => setDay(idx, [...day, nextRange(day)])}
                    aria-label={`Добавить интервал: ${WEEKDAY_NAMES[idx]}`}
                  >
                    <IconPlus size={16} />
                  </ActionIcon>
                </Tooltip>
                <Tooltip label="Скопировать на все дни">
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    onClick={() => onChange(value.map(() => day.map((r) => ({ ...r }))))}
                    aria-label={`Скопировать ${WEEKDAY_NAMES[idx]} на все дни`}
                  >
                    <IconCopy size={16} />
                  </ActionIcon>
                </Tooltip>
              </Group>
            </Group>
            {isOpen && (
              <Stack gap={6} mt="xs" pl={{ base: 0, sm: 54 }}>
                {day.map((range, rIdx) => (
                  <Stack key={rIdx} gap={2}>
                    <Group gap="xs" wrap="wrap">
                      <Select
                        aria-label={`${weekdayShort(idx + 1)} открытие ${rIdx + 1}`}
                        data={OPEN_OPTIONS}
                        value={range.opens_at}
                        onChange={(v) =>
                          v &&
                          setDay(
                            idx,
                            day.map((r, i) => (i === rIdx ? { ...r, opens_at: v } : r)),
                          )
                        }
                        searchable
                        allowDeselect={false}
                        w={100}
                        size="sm"
                        error={!!errors[rIdx]}
                      />
                      <Text c="dimmed">—</Text>
                      <Select
                        aria-label={`${weekdayShort(idx + 1)} закрытие ${rIdx + 1}`}
                        data={CLOSE_OPTIONS}
                        value={range.closes_at}
                        onChange={(v) =>
                          v &&
                          setDay(
                            idx,
                            day.map((r, i) => (i === rIdx ? { ...r, closes_at: v } : r)),
                          )
                        }
                        searchable
                        allowDeselect={false}
                        w={100}
                        size="sm"
                        error={!!errors[rIdx]}
                      />
                      <Tooltip label="Удалить интервал">
                        <ActionIcon
                          variant="subtle"
                          color="gray"
                          onClick={() =>
                            setDay(
                              idx,
                              day.filter((_, i) => i !== rIdx),
                            )
                          }
                          aria-label="Удалить интервал"
                        >
                          <IconTrash size={16} />
                        </ActionIcon>
                      </Tooltip>
                    </Group>
                    {errors[rIdx] && (
                      <Text size="xs" c="red">
                        {errors[rIdx]}
                      </Text>
                    )}
                  </Stack>
                ))}
              </Stack>
            )}
          </Paper>
        );
      })}
    </Stack>
  );
}
