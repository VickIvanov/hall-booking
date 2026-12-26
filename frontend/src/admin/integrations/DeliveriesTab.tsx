import { useState } from 'react';
import {
  Badge,
  Button,
  Code,
  Group,
  Modal,
  Paper,
  ScrollArea,
  Select,
  Stack,
  Table,
  Text,
  Tooltip,
} from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconRefresh } from '@tabler/icons-react';
import type { DeliveryStatus, WebhookDeliveryDto } from '@hb/shared';
import { formatDateTime } from '../../lib/format';
import {
  useDeliveries,
  useDelivery,
  useEndpoints,
  useRetryDelivery,
  type DeliveryFilters,
} from '../api/integrations';
import { notifySuccess } from '../components/notify';
import { EmptyState, QueryState } from '../components/QueryState';
import { DELIVERY_STATUS, deliveryResponseView, EVENT_LABEL, shortId } from './labels';

export function DeliveriesTab({ bid, tz }: { bid: string; tz: string }) {
  const endpoints = useEndpoints(bid);
  const [filters, setFilters] = useState<DeliveryFilters>({});
  const deliveries = useDeliveries(bid, filters);
  const retry = useRetryDelivery(bid);
  const [detailId, setDetailId] = useState<string | null>(null);

  const doRetry = (d: WebhookDeliveryDto) =>
    retry.mutate(d.id, { onSuccess: () => notifySuccess('Доставка поставлена в очередь') });
  // Phones: cards instead of a 900px table, so status, error and «Повторить» are visible without swiping.
  const isPhone = useMediaQuery('(max-width: 47.99em)');
  const retryButton = (d: WebhookDeliveryDto) =>
    (d.status === 'failed' || d.status === 'dead') && (
      <Button
        size="compact-xs"
        variant="light"
        leftSection={<IconRefresh size={12} />}
        onClick={() => doRetry(d)}
        loading={retry.isPending && retry.variables === d.id}
      >
        Повторить
      </Button>
    );
  const statusCell = (d: WebhookDeliveryDto) => (
    <Stack gap={0}>
      <Badge variant="light" color={DELIVERY_STATUS[d.status].color} size="sm">
        {DELIVERY_STATUS[d.status].label}
      </Badge>
      {d.status === 'failed' && d.next_attempt_at && (
        <Text size="xs" c="dimmed">
          повтор {formatDateTime(d.next_attempt_at, tz)}
        </Text>
      )}
    </Stack>
  );

  return (
    <Stack>
      <Group justify="space-between">
        <Group gap="sm">
          <Select
            aria-label="Подключение"
            placeholder="Все подключения"
            data={(endpoints.data ?? []).map((e) => ({ value: e.id, label: e.name }))}
            value={filters.endpoint_id ?? null}
            onChange={(v) => setFilters((f) => ({ ...f, endpoint_id: v ?? undefined }))}
            clearable
            w={220}
          />
          <Select
            aria-label="Статус"
            placeholder="Все статусы"
            data={(Object.keys(DELIVERY_STATUS) as DeliveryStatus[]).map((s) => ({
              value: s,
              label: DELIVERY_STATUS[s].label,
            }))}
            value={filters.status ?? null}
            onChange={(v) => setFilters((f) => ({ ...f, status: (v as DeliveryStatus | null) ?? undefined }))}
            clearable
            w={200}
          />
        </Group>
        <Text size="xs" c="dimmed">
          Обновляется автоматически каждые 5 секунд
        </Text>
      </Group>
      <QueryState
        isPending={deliveries.isPending}
        error={deliveries.error}
        onRetry={() => void deliveries.refetch()}
      >
        {(deliveries.data ?? []).length === 0 ? (
          <EmptyState
            title="Доставок пока нет"
            description="Создайте или измените бронирование — событие появится здесь через несколько секунд."
          />
        ) : isPhone ? (
          <Stack gap="xs">
            {(deliveries.data ?? []).map((d) => {
              const view = deliveryResponseView(d);
              return (
                <Paper
                  key={d.id}
                  withBorder
                  p="sm"
                  data-testid="delivery-card"
                  style={{ cursor: 'pointer' }}
                  onClick={() => setDetailId(d.id)}
                >
                  <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
                    <Stack gap={4} style={{ minWidth: 0 }}>
                      <Group gap={6}>
                        <Badge variant="outline" size="sm">
                          {EVENT_LABEL[d.event_type]}
                        </Badge>
                        {statusCell(d)}
                      </Group>
                      <Text size="xs" c="dimmed">
                        {formatDateTime(d.created_at, tz)} · {d.endpoint_name} · бронь{' '}
                        <Text span ff="monospace" inherit>
                          {shortId(d.booking_id)}
                        </Text>{' '}
                        · попыток: {view.attemptsLabel}
                      </Text>
                      {view.statusText && (
                        <Text
                          size="xs"
                          c={view.afterManualRetry ? 'dimmed' : d.last_status_code! < 300 ? 'teal' : 'red'}
                        >
                          {view.statusText}
                        </Text>
                      )}
                      {view.error && (
                        <Text size="xs" c="red" style={{ overflowWrap: 'anywhere' }}>
                          {view.error}
                        </Text>
                      )}
                      {view.hint && (
                        <Text size="xs" c="dimmed" data-testid="delivery-hint">
                          {view.hint}
                        </Text>
                      )}
                    </Stack>
                    <div onClick={(e) => e.stopPropagation()}>{retryButton(d)}</div>
                  </Group>
                </Paper>
              );
            })}
          </Stack>
        ) : (
          <Table.ScrollContainer minWidth={900}>
            <Table striped highlightOnHover verticalSpacing="xs" fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Создано</Table.Th>
                  <Table.Th>Событие</Table.Th>
                  <Table.Th>Бронирование</Table.Th>
                  <Table.Th>Подключение</Table.Th>
                  <Table.Th>Статус</Table.Th>
                  <Table.Th ta="right">Попыток</Table.Th>
                  <Table.Th>Последний ответ</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(deliveries.data ?? []).map((d) => {
                  const view = deliveryResponseView(d);
                  return (
                    <Table.Tr key={d.id} style={{ cursor: 'pointer' }} onClick={() => setDetailId(d.id)}>
                      <Table.Td>{formatDateTime(d.created_at, tz)}</Table.Td>
                      <Table.Td>
                        <Badge variant="outline" size="sm">
                          {EVENT_LABEL[d.event_type]}
                        </Badge>
                      </Table.Td>
                      <Table.Td ff="monospace">{shortId(d.booking_id)}</Table.Td>
                      <Table.Td>{d.endpoint_name}</Table.Td>
                      <Table.Td>{statusCell(d)}</Table.Td>
                      <Table.Td ta="right" data-testid="delivery-attempts">
                        {view.attemptsLabel}
                      </Table.Td>
                      <Table.Td maw={260} data-testid="delivery-response">
                        {view.statusText && (
                          <Badge
                            variant="dot"
                            color={
                              view.afterManualRetry ? 'gray' : d.last_status_code! < 300 ? 'teal' : 'red'
                            }
                            size="sm"
                          >
                            {view.statusText}
                          </Badge>
                        )}
                        {view.error && (
                          <Tooltip label={view.error} multiline maw={360}>
                            <Text size="xs" c="red" truncate>
                              {view.error}
                            </Text>
                          </Tooltip>
                        )}
                        {view.hint && (
                          <Text size="xs" c="dimmed" data-testid="delivery-hint">
                            {view.hint}
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td onClick={(e) => e.stopPropagation()}>{retryButton(d)}</Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>
      <DeliveryDetails bid={bid} tz={tz} id={detailId} onClose={() => setDetailId(null)} />
    </Stack>
  );
}

function DeliveryDetails({
  bid,
  tz,
  id,
  onClose,
}: {
  bid: string;
  tz: string;
  id: string | null;
  onClose: () => void;
}) {
  const d = useDelivery(bid, id);
  return (
    <Modal opened={id !== null} onClose={onClose} title="Доставка вебхука" size="xl" centered>
      <QueryState isPending={d.isPending} error={d.error}>
        {d.data && (
          <Stack gap="sm">
            <Group gap="xs">
              <Badge variant="light" color={DELIVERY_STATUS[d.data.status].color}>
                {DELIVERY_STATUS[d.data.status].label}
              </Badge>
              <Text size="sm">
                {d.data.event_type} → {d.data.endpoint_name}
              </Text>
            </Group>
            <Text size="sm">
              <Text span c="dimmed">
                X-Webhook-Id:{' '}
              </Text>
              <Code>{d.data.event_id}</Code>
            </Text>
            <Text size="sm" c="dimmed">
              Попыток: {deliveryResponseView(d.data).attemptsLabel}
              {d.data.last_attempt_at && ` · последняя ${formatDateTime(d.data.last_attempt_at, tz)}`}
              {d.data.delivered_at && ` · доставлено ${formatDateTime(d.data.delivered_at, tz)}`}
            </Text>
            {d.data.last_error && (
              <Text size="sm" c="red">
                {d.data.last_error}
              </Text>
            )}
            <Text size="sm" fw={500}>
              Тело запроса
            </Text>
            <ScrollArea.Autosize mah={420}>
              <Code block>{JSON.stringify(d.data.payload, null, 2)}</Code>
            </ScrollArea.Autosize>
          </Stack>
        )}
      </QueryState>
    </Modal>
  );
}
