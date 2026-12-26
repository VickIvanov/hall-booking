import { useMemo } from 'react';
import { ActionIcon, Group, Popover, ScrollArea, Stack, Text, UnstyledButton } from '@mantine/core';
import { DatePicker } from '@mantine/dates';
import { useDisclosure } from '@mantine/hooks';
import { IconCalendar } from '@tabler/icons-react';
import { dayjs } from '../../lib/dayjs';
import classes from './booking.module.css';

const STRIP_DAYS = 14;
const MAX_DAYS_AHEAD = 180;

interface DayPickerProps {
  /** Selected local date YYYY-MM-DD. */
  value: string;
  /** Today in the business timezone, YYYY-MM-DD. */
  today: string;
  onChange(date: string): void;
}

/** Horizontal strip of the next two weeks + a calendar popover for later dates. */
export function DayPicker({ value, today, onChange }: DayPickerProps) {
  const [opened, { close, toggle }] = useDisclosure(false);
  const days = useMemo(() => {
    const first = dayjs(today);
    const strip = Array.from({ length: STRIP_DAYS }, (_, i) => first.add(i, 'day').format('YYYY-MM-DD'));
    // Keep a date picked from the calendar visible in the strip.
    if (!strip.includes(value) && value > today) strip.push(value);
    return strip;
  }, [today, value]);

  return (
    <Group gap="xs" wrap="nowrap" align="stretch">
      <ScrollArea type="never" style={{ flex: 1, minWidth: 0 }}>
        <Group gap={6} wrap="nowrap" role="radiogroup" aria-label="Дата">
          {days.map((d) => {
            const date = dayjs(d);
            const selected = d === value;
            const weekend = date.isoWeekday() >= 6;
            return (
              <UnstyledButton
                key={d}
                role="radio"
                aria-checked={selected}
                aria-label={date.format('D MMMM, dddd')}
                className={classes.day}
                data-selected={selected || undefined}
                data-weekend={weekend || undefined}
                onClick={() => onChange(d)}
              >
                <Stack gap={0} align="center">
                  <Text size="xs" tt="uppercase" className={classes.dayWeekday}>
                    {d === today ? 'сег' : date.format('dd')}
                  </Text>
                  <Text fw={700} size="lg" lh={1.2}>
                    {date.format('D')}
                  </Text>
                  <Text size="xs" className={classes.dayMonth}>
                    {date.format('MMM')}
                  </Text>
                </Stack>
              </UnstyledButton>
            );
          })}
        </Group>
      </ScrollArea>
      <Popover opened={opened} onChange={(o) => !o && close()} position="bottom-end" shadow="md">
        <Popover.Target>
          <ActionIcon
            variant="default"
            size="xl"
            h="auto"
            onClick={toggle}
            aria-label="Выбрать дату в календаре"
          >
            <IconCalendar size={20} />
          </ActionIcon>
        </Popover.Target>
        <Popover.Dropdown>
          <DatePicker
            value={dayjs(value).toDate()}
            minDate={dayjs(today).toDate()}
            maxDate={dayjs(today).add(MAX_DAYS_AHEAD, 'day').toDate()}
            onChange={(d) => {
              if (d) {
                onChange(dayjs(d).format('YYYY-MM-DD'));
                close();
              }
            }}
          />
        </Popover.Dropdown>
      </Popover>
    </Group>
  );
}
