import { Badge, Button, Card, Group, SimpleGrid, Stack, Text } from '@mantine/core';
import { IconBuildingWarehouse, IconClock, IconPlus, IconUsers } from '@tabler/icons-react';
import { Link } from 'react-router-dom';
import { formatRub } from '../lib/format';
import { useHalls } from './api/halls';
import { useLocations } from './api/business';
import { EmptyState, QueryState } from './components/QueryState';
import { PageHeader } from './components/PageHeader';
import { summarizeSchedule } from './lib/workingHours';
import { formatDuration } from './calendar/layout';
import { useBid } from './useBid';

export function HallsPage() {
  const bid = useBid();
  const halls = useHalls(bid);
  const locations = useLocations(bid);
  const locationName = (id: string) => locations.data?.find((l) => l.id === id)?.name;
  const multiLocation = (locations.data?.length ?? 0) > 1;
  const addButton = (
    <Button component={Link} to={`/admin/${bid}/halls/new`} leftSection={<IconPlus size={16} />}>
      Добавить зал
    </Button>
  );

  return (
    <>
      <PageHeader title="Залы" description="Залы, цены по умолчанию и часы работы" actions={addButton} />
      <QueryState isPending={halls.isPending} error={halls.error} onRetry={() => void halls.refetch()}>
        {halls.data?.length === 0 ? (
          <EmptyState
            icon={<IconBuildingWarehouse size={26} />}
            title="Залов пока нет"
            description="Добавьте первый зал, чтобы клиенты могли его бронировать"
            action={addButton}
          />
        ) : (
          <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }}>
            {halls.data?.map((h) => (
              <Card
                key={h.id}
                withBorder
                padding="lg"
                component={Link}
                to={`/admin/${bid}/halls/${h.id}`}
                style={{ opacity: h.is_active ? 1 : 0.65 }}
              >
                <Stack gap="xs">
                  <Group justify="space-between" wrap="nowrap">
                    <Text fw={600} truncate>
                      {h.name}
                    </Text>
                    <Badge variant="light" color={h.is_active ? 'teal' : 'gray'}>
                      {h.is_active ? 'Активен' : 'Скрыт'}
                    </Badge>
                  </Group>
                  {multiLocation && (
                    <Text size="xs" c="dimmed">
                      {locationName(h.location_id)}
                    </Text>
                  )}
                  <Text size="lg" fw={700}>
                    {formatRub(h.base_price_per_hour)}
                    <Text span size="sm" c="dimmed" fw={400}>
                      {' '}
                      / час
                    </Text>
                  </Text>
                  <Group gap="xs" c="dimmed" wrap="nowrap" align="flex-start">
                    <IconClock size={14} style={{ marginTop: 3, flexShrink: 0 }} />
                    <Text size="sm">{summarizeSchedule(h.working_hours)}</Text>
                  </Group>
                  <Group gap="md" c="dimmed">
                    <Text size="xs">
                      от {formatDuration(h.min_duration_min)}, шаг {h.slot_step_min} мин
                    </Text>
                    {h.capacity != null && (
                      <Group gap={4}>
                        <IconUsers size={14} />
                        <Text size="xs">до {h.capacity} чел.</Text>
                      </Group>
                    )}
                    {h.area_m2 != null && <Text size="xs">{h.area_m2} м²</Text>}
                  </Group>
                </Stack>
              </Card>
            ))}
          </SimpleGrid>
        )}
      </QueryState>
    </>
  );
}
