import { useState, type FormEvent } from 'react';
import { Alert, Badge, Button, Group, Modal, Stack, Table, Text, TextInput } from '@mantine/core';
import { IconAlertTriangle, IconKey, IconPlus } from '@tabler/icons-react';
import type { CreateApiKeyResponse } from '@hb/shared';
import { formatDateTime } from '../../lib/format';
import { useApiKeyMutations, useApiKeys } from '../api/integrations';
import { CodeBlock, CopyField } from '../components/CopyField';
import { ConfirmButton } from '../components/ConfirmButton';
import { notifySuccess } from '../components/notify';
import { EmptyState, QueryState } from '../components/QueryState';
import { buildExternalApiCurl } from '../lib/curl';

export function ApiKeysTab({ bid, tz }: { bid: string; tz: string }) {
  const keys = useApiKeys(bid);
  const m = useApiKeyMutations(bid);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('CRM');
  const [created, setCreated] = useState<CreateApiKeyResponse | null>(null);
  const origin = window.location.origin;

  const create = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    m.create.mutate(
      { name: name.trim() },
      {
        onSuccess: (res) => {
          setCreating(false);
          setCreated(res);
        },
      },
    );
  };

  return (
    <Stack>
      <Group justify="space-between" align="flex-start">
        <Text size="sm" c="dimmed" maw={680} style={{ overflowWrap: 'anywhere' }}>
          API-ключ даёт внешней системе доступ к REST API бронирований этого бизнеса (
          <code>/api/v1/external/bookings</code>): чтение, создание и изменение. Изменяющие запросы
          поддерживают заголовок <code>Idempotency-Key</code> — повтор запроса не создаст дубль. Документация:{' '}
          <a href="/api/docs" target="_blank" rel="noreferrer">
            /api/docs
          </a>
          .
        </Text>
        <Button leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)}>
          Создать ключ
        </Button>
      </Group>
      <QueryState isPending={keys.isPending} error={keys.error} onRetry={() => void keys.refetch()}>
        {(keys.data ?? []).length === 0 ? (
          <EmptyState
            icon={<IconKey size={26} />}
            title="Ключей нет"
            description="Создайте ключ для интеграции с CRM."
          />
        ) : (
          <Table.ScrollContainer minWidth={720} data-testid="api-keys-scroll">
            <Table striped verticalSpacing="xs" fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Название</Table.Th>
                  <Table.Th>Ключ</Table.Th>
                  <Table.Th>Создан</Table.Th>
                  <Table.Th>Последнее использование</Table.Th>
                  <Table.Th>Статус</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(keys.data ?? []).map((k) => (
                  <Table.Tr key={k.id} style={{ opacity: k.revoked_at ? 0.6 : 1 }}>
                    <Table.Td>{k.name}</Table.Td>
                    <Table.Td ff="monospace">{k.key_prefix}…</Table.Td>
                    <Table.Td>{formatDateTime(k.created_at, tz)}</Table.Td>
                    <Table.Td>{k.last_used_at ? formatDateTime(k.last_used_at, tz) : '—'}</Table.Td>
                    <Table.Td style={{ whiteSpace: 'nowrap' }}>
                      <Badge variant="light" color={k.revoked_at ? 'gray' : 'teal'} size="sm">
                        {k.revoked_at ? 'Отозван' : 'Активен'}
                      </Badge>
                    </Table.Td>
                    <Table.Td style={{ whiteSpace: 'nowrap' }}>
                      {!k.revoked_at && (
                        <ConfirmButton
                          size="compact-xs"
                          variant="subtle"
                          color="red"
                          title={`Отозвать ключ «${k.name}»?`}
                          message="Запросы с этим ключом сразу начнут получать 401."
                          confirmLabel="Отозвать"
                          onConfirm={() =>
                            m.revoke.mutate(k.id, { onSuccess: () => notifySuccess('Ключ отозван') })
                          }
                        >
                          Отозвать
                        </ConfirmButton>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>

      <Modal opened={creating} onClose={() => setCreating(false)} title="Новый API-ключ" centered>
        <form onSubmit={create}>
          <Stack>
            <TextInput
              label="Название"
              description="Чтобы понимать, кто пользуется ключом"
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
              error={!name.trim() && 'Укажите название'}
              data-autofocus
            />
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setCreating(false)}>
                Отмена
              </Button>
              <Button type="submit" loading={m.create.isPending}>
                Создать
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      <Modal
        opened={created !== null}
        onClose={() => setCreated(null)}
        title="Ключ создан"
        size="lg"
        centered
      >
        {created && (
          <Stack>
            <Alert color="yellow" icon={<IconAlertTriangle size={18} />}>
              Скопируйте ключ сейчас — мы храним только его хэш и больше не сможем его показать.
            </Alert>
            <CopyField label={created.api_key.name} value={created.key} data-testid="new-api-key" />
            <CodeBlock label="Пример использования" code={buildExternalApiCurl(origin, created.key)} />
            <Group justify="flex-end">
              <Button onClick={() => setCreated(null)}>Я сохранил ключ</Button>
            </Group>
          </Stack>
        )}
      </Modal>
    </Stack>
  );
}
