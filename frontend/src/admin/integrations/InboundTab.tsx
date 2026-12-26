import { useState } from 'react';
import { Badge, Code, Modal, ScrollArea, Stack, Table, Text, Tooltip } from '@mantine/core';
import type { InboundEventDto } from '@hb/shared';
import { formatDateTime } from '../../lib/format';
import { useEndpoints, useInboundEvents } from '../api/integrations';
import { EmptyState, QueryState } from '../components/QueryState';
import { inboundResultReason, inboundTypeLabel, shortId } from './labels';

function resultBadge(status: number) {
  if (status < 300) return { color: 'teal', label: `${status} OK` };
  if (status === 404) return { color: 'orange', label: '404 не найдено' };
  if (status === 409) return { color: 'orange', label: '409 конфликт' };
  return { color: 'red', label: String(status) };
}

/** Log of signed inbound events (deduplicated by event_id; duplicates replay the stored result). */
export function InboundTab({ bid, tz }: { bid: string; tz: string }) {
  const events = useInboundEvents(bid);
  const endpoints = useEndpoints(bid);
  const [detail, setDetail] = useState<InboundEventDto | null>(null);
  const endpointName = (id: string) => endpoints.data?.find((e) => e.id === id)?.name ?? shortId(id);

  return (
    <Stack>
      <Text size="sm" c="dimmed" maw={720}>
        Внешняя система может подтвердить или отменить бронирование, отправив подписанное событие на входящий
        адрес подключения. Каждое событие обрабатывается ровно один раз: повтор с тем же <code>event_id</code>{' '}
        вернёт сохранённый результат.
      </Text>
      <QueryState isPending={events.isPending} error={events.error} onRetry={() => void events.refetch()}>
        {(events.data ?? []).length === 0 ? (
          <EmptyState
            title="Входящих событий пока нет"
            description="Отправьте событие из мок CRM (кнопки «подтвердить» / «отменить») или примером curl на вкладке «Вебхуки»."
          />
        ) : (
          <Table.ScrollContainer minWidth={760}>
            <Table striped highlightOnHover verticalSpacing="xs" fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Получено</Table.Th>
                  <Table.Th>event_id</Table.Th>
                  <Table.Th>Тип</Table.Th>
                  <Table.Th>Бронирование</Table.Th>
                  <Table.Th>Подключение</Table.Th>
                  <Table.Th>Результат</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(events.data ?? []).map((e) => {
                  const r = resultBadge(e.result_status);
                  const reason = inboundResultReason(e.result_status, e.result_body);
                  return (
                    <Table.Tr key={e.id} style={{ cursor: 'pointer' }} onClick={() => setDetail(e)}>
                      <Table.Td>{formatDateTime(e.received_at, tz)}</Table.Td>
                      <Table.Td ff="monospace" maw={200}>
                        <Text size="sm" truncate>
                          {e.event_id}
                        </Text>
                      </Table.Td>
                      <Table.Td title={e.type}>{inboundTypeLabel(e.type)}</Table.Td>
                      <Table.Td ff="monospace">{e.booking_id ? shortId(e.booking_id) : '—'}</Table.Td>
                      <Table.Td>{endpointName(e.endpoint_id)}</Table.Td>
                      <Table.Td>
                        <Stack gap={2} align="flex-start">
                          <Tooltip label={reason} disabled={!reason} multiline maw={320}>
                            <Badge variant="light" color={r.color} size="sm">
                              {r.label}
                            </Badge>
                          </Tooltip>
                          {reason && (
                            <Text size="xs" c="dimmed" maw={260} data-testid="inbound-reason">
                              {reason}
                            </Text>
                          )}
                        </Stack>
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>
      <Modal
        opened={detail !== null}
        onClose={() => setDetail(null)}
        title="Входящее событие"
        size="xl"
        centered
      >
        {detail && (
          <Stack gap="sm">
            <Text size="sm">
              Тип: <b>{inboundTypeLabel(detail.type)}</b> <Code>{detail.type}</Code>
            </Text>
            {inboundResultReason(detail.result_status, detail.result_body) && (
              <Text size="sm" c="orange">
                {inboundResultReason(detail.result_status, detail.result_body)}
              </Text>
            )}
            <Text size="sm" fw={500}>
              Запрос
            </Text>
            <ScrollArea.Autosize mah={260}>
              <Code block>{JSON.stringify(detail.payload, null, 2)}</Code>
            </ScrollArea.Autosize>
            <Text size="sm" fw={500}>
              Ответ (HTTP {detail.result_status})
            </Text>
            <ScrollArea.Autosize mah={260}>
              <Code block>{JSON.stringify(detail.result_body, null, 2)}</Code>
            </ScrollArea.Autosize>
          </Stack>
        )}
      </Modal>
    </Stack>
  );
}
