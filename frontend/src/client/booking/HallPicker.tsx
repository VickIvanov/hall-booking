import { Badge, Group, SimpleGrid, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconRuler2, IconUsers } from '@tabler/icons-react';
import type { HallAvailability, PublicHallDto } from '@hb/shared';
import { formatRub } from '../../lib/format';
import { priceRange } from './slots';
import classes from './booking.module.css';

interface HallPickerProps {
  halls: readonly PublicHallDto[];
  /** Availability for the selected date, by hall id (undefined while loading). */
  availability: ReadonlyMap<string, HallAvailability> | undefined;
  value: string | null;
  onChange(hallId: string): void;
}

export function HallPicker({ halls, availability, value, onChange }: HallPickerProps) {
  return (
    <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="xs" role="radiogroup" aria-label="Зал">
      {halls.map((hall) => {
        const hallAvailability = availability?.get(hall.id);
        return (
          <UnstyledButton
            key={hall.id}
            className={classes.hall}
            role="radio"
            aria-checked={hall.id === value}
            data-selected={hall.id === value || undefined}
            onClick={() => onChange(hall.id)}
          >
            <Stack gap={4}>
              <Group justify="space-between" wrap="nowrap" gap="xs">
                <Text fw={600} lineClamp={1}>
                  {hall.name}
                </Text>
                <HallDayBadge availability={hallAvailability} />
              </Group>
              <Group gap="sm" c="dimmed">
                {hall.area_m2 != null && (
                  <Group gap={4} wrap="nowrap">
                    <IconRuler2 size={14} />
                    <Text size="xs">{hall.area_m2} м²</Text>
                  </Group>
                )}
                {hall.capacity != null && (
                  <Group gap={4} wrap="nowrap">
                    <IconUsers size={14} />
                    <Text size="xs">до {hall.capacity} чел.</Text>
                  </Group>
                )}
                <Text size="xs">{hallPriceLabel(hall, hallAvailability)}</Text>
              </Group>
              {hall.description && (
                <Text size="xs" c="dimmed" lineClamp={2}>
                  {hall.description}
                </Text>
              )}
            </Stack>
          </UnstyledButton>
        );
      })}
    </SimpleGrid>
  );
}

function HallDayBadge({ availability }: { availability: HallAvailability | undefined }) {
  if (!availability) return null;
  if (availability.open.length === 0)
    return (
      <Badge color="gray" variant="light" size="sm">
        Закрыто
      </Badge>
    );
  const free = availability.slots.filter((s) => s.available).length;
  if (free === 0)
    return (
      <Badge color="red" variant="light" size="sm">
        Нет мест
      </Badge>
    );
  return (
    <Badge color="green" variant="light" size="sm">
      Есть время
    </Badge>
  );
}

function hallPriceLabel(hall: PublicHallDto, availability: HallAvailability | undefined): string {
  const range = availability ? priceRange(availability.slots) : null;
  if (!range) return `${formatRub(hall.base_price_per_hour)}/ч`;
  if (range.min === range.max) return `${formatRub(range.min)}/ч`;
  return `${formatRub(range.min)}–${formatRub(range.max)}/ч`;
}
