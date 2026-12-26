import { Badge, Group, SimpleGrid, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconMapPin, IconRuler2, IconUsers } from '@tabler/icons-react';
import type { HallAvailability, PublicBusinessDto, PublicHallDto } from '@hb/shared';
import { locationLabel } from '../text';
import { hallPriceLabel } from './slots';
import classes from './booking.module.css';

interface HallPickerProps {
  halls: readonly PublicHallDto[];
  /** Availability for the selected date, by hall id (undefined while loading). */
  availability: ReadonlyMap<string, HallAvailability> | undefined;
  value: string | null;
  onChange(hallId: string): void;
  /** Business locations; with more than one, every card says where the hall is. */
  locations?: PublicBusinessDto['locations'];
  /** The selected day (YYYY-MM-DD): prices on the cards are that day's and say so. */
  date: string;
}

export function HallPicker({ halls, availability, value, onChange, locations = [], date }: HallPickerProps) {
  const showLocation = locations.length > 1;
  const locationOf = (hall: PublicHallDto) => locations.find((l) => l.id === hall.location_id);
  return (
    <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="xs" role="radiogroup" aria-label="Зал">
      {halls.map((hall) => {
        const hallAvailability = availability?.get(hall.id);
        const location = showLocation ? locationOf(hall) : undefined;
        const priceLabel = hallPriceLabel(hallAvailability, date);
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
              {/* The name wraps instead of being clipped; badges never shrink (theme), so «Есть время» stays readable. */}
              <Group justify="space-between" wrap="nowrap" gap="xs" align="flex-start">
                <Text fw={600} style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  {hall.name}
                </Text>
                <HallDayBadge availability={hallAvailability} />
              </Group>
              {location && (
                <Group gap={4} wrap="nowrap" c="dimmed" data-testid="hall-location">
                  <IconMapPin size={14} style={{ flexShrink: 0 }} />
                  <Text size="xs">{locationLabel(location)}</Text>
                </Group>
              )}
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
                {priceLabel && (
                  <Text
                    size="xs"
                    data-testid="hall-price"
                    title="Цена зависит от дня и времени — здесь выбранный день"
                  >
                    {priceLabel}
                  </Text>
                )}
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
