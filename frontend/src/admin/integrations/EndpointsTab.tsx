import { useState } from 'react';
import {
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  Modal,
  SegmentedControl,
  Stack,
  Switch,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import {
  IconEye,
  IconEyeOff,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconTrash,
  IconWebhook,
} from '@tabler/icons-react';
import { WEBHOOK_EVENT_TYPES, type IntegrationEndpointDto, type WebhookEventType } from '@hb/shared';
import { useEndpointMutations, useEndpointSecret, useEndpoints } from '../api/integrations';
import { CodeBlock, CopyField } from '../components/CopyField';
import { ConfirmButton } from '../components/ConfirmButton';
import { notifySuccess } from '../components/notify';
import { EmptyState, QueryState } from '../components/QueryState';
import { buildInboundCurl } from '../lib/curl';
import { emptyEndpointForm, EVENT_LABEL, validateEndpoint, type EndpointForm } from './labels';

const MOCK_URLS = [
  { label: 'Мок CRM (docker)', url: 'http://mock-crm:4000/webhooks/hall-booking' },
  { label: 'Мок CRM (локально)', url: 'http://localhost:4000/webhooks/hall-booking' },
];

export function EndpointsTab({ bid }: { bid: string }) {
  const endpoints = useEndpoints(bid);
  const m = useEndpointMutations(bid);
  const [editing, setEditing] = useState<{ id: string | null; values: EndpointForm } | null>(null);

  return (
    <Stack>
      <Group justify="space-between" align="flex-start">
        <Text size="sm" c="dimmed" maw={680}>
          При создании, изменении и отмене бронирования (из админки, клиентом или по API) мы отправляем
          подписанный POST на адрес внешней системы. Неудачные доставки повторяются с нарастающей паузой;
          каждое событие имеет уникальный <code>X-Webhook-Id</code> для защиты от дублей.
        </Text>
        <Button
          leftSection={<IconPlus size={16} />}
          onClick={() => setEditing({ id: null, values: emptyEndpointForm() })}
        >
          Подключить систему
        </Button>
      </Group>
      <QueryState
        isPending={endpoints.isPending}
        error={endpoints.error}
        onRetry={() => void endpoints.refetch()}
      >
        {(endpoints.data ?? []).length === 0 ? (
          <EmptyState
            icon={<IconWebhook size={26} />}
            title="Нет подключённых систем"
            description={
              <>
                Подключите CRM, чтобы она узнавала о бронированиях. Для демо есть мок amoCRM:{' '}
                <Anchor href="http://localhost:4000" target="_blank" size="sm">
                  localhost:4000
                </Anchor>
              </>
            }
          />
        ) : (
          (endpoints.data ?? []).map((ep) => (
            <EndpointCard
              key={ep.id}
              bid={bid}
              ep={ep}
              onEdit={() =>
                setEditing({
                  id: ep.id,
                  values: {
                    name: ep.name,
                    url: ep.url,
                    event_types: ep.event_types,
                    is_active: ep.is_active,
                  },
                })
              }
            />
          ))
        )}
      </QueryState>

      <Modal
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Настройки подключения' : 'Подключить внешнюю систему'}
        size="lg"
        centered
      >
        {editing && (
          <EndpointFormView
            key={editing.id ?? 'new'}
            initial={editing.values}
            saving={m.create.isPending || m.update.isPending}
            onCancel={() => setEditing(null)}
            onSubmit={(v) => {
              const body = { ...v, name: v.name.trim(), url: v.url.trim() };
              if (editing.id)
                m.update.mutate(
                  { id: editing.id, body },
                  {
                    onSuccess: () => {
                      notifySuccess('Подключение обновлено');
                      setEditing(null);
                    },
                  },
                );
              else
                m.create.mutate(body, {
                  onSuccess: () => {
                    notifySuccess(
                      'Система подключена. Секрет для проверки подписи — в карточке подключения.',
                    );
                    setEditing(null);
                  },
                });
            }}
          />
        )}
      </Modal>
    </Stack>
  );
}

function EndpointCard({ bid, ep, onEdit }: { bid: string; ep: IntegrationEndpointDto; onEdit: () => void }) {
  const m = useEndpointMutations(bid);
  const [reveal, setReveal] = useState(false);
  const secret = useEndpointSecret(bid, ep.id, reveal);
  const [kind, setKind] = useState<'status_changed' | 'cancelled'>('cancelled');
  const [showCurl, setShowCurl] = useState(false);
  const shownSecret = reveal && secret.data ? secret.data.secret : null;

  return (
    <Card withBorder padding="lg">
      <Stack gap="sm">
        <Group justify="space-between" wrap="nowrap">
          <Group gap="sm" wrap="nowrap">
            <Title order={4}>{ep.name}</Title>
            <Badge variant="light" color={ep.is_active ? 'teal' : 'gray'}>
              {ep.is_active ? 'Активно' : 'Выключено'}
            </Badge>
          </Group>
          <Group gap={4} wrap="nowrap">
            <Switch
              aria-label="Активно"
              checked={ep.is_active}
              onChange={(e) => m.update.mutate({ id: ep.id, body: { is_active: e.currentTarget.checked } })}
            />
            <Tooltip label="Изменить">
              <ActionIcon variant="subtle" onClick={onEdit} aria-label="Изменить подключение">
                <IconPencil size={16} />
              </ActionIcon>
            </Tooltip>
            <ConfirmButton
              variant="subtle"
              color="red"
              size="compact-sm"
              px={6}
              aria-label="Удалить подключение"
              title={`Удалить «${ep.name}»?`}
              message="Вебхуки перестанут отправляться, входящие запросы по этому адресу будут отклоняться."
              confirmLabel="Удалить"
              onConfirm={() =>
                m.remove.mutate(ep.id, { onSuccess: () => notifySuccess('Подключение удалено') })
              }
            >
              <IconTrash size={16} />
            </ConfirmButton>
          </Group>
        </Group>

        <CopyField label="Исходящие вебхуки отправляются на" value={ep.url} size="sm" />
        <Group gap={6}>
          <Text size="sm" c="dimmed">
            События:
          </Text>
          {ep.event_types.map((t) => (
            <Badge key={t} variant="outline" size="sm" title={t}>
              {EVENT_LABEL[t]}
            </Badge>
          ))}
        </Group>

        <Group align="flex-end" gap="xs" wrap="nowrap">
          <CopyField
            label="Секрет подписи (HMAC-SHA256)"
            value={shownSecret ?? ep.secret_preview}
            size="sm"
            style={{ flex: 1 }}
          />
          <Tooltip label={reveal ? 'Скрыть' : 'Показать секрет'}>
            <ActionIcon
              variant="default"
              size={30}
              onClick={() => setReveal((r) => !r)}
              loading={reveal && secret.isFetching}
              aria-label={reveal ? 'Скрыть секрет' : 'Показать секрет'}
            >
              {reveal ? <IconEyeOff size={16} /> : <IconEye size={16} />}
            </ActionIcon>
          </Tooltip>
          <ConfirmButton
            variant="default"
            size="xs"
            h={30}
            leftSection={<IconRefresh size={14} />}
            loading={m.rotate.isPending}
            title="Сменить секрет?"
            message="Старый секрет сразу перестанет действовать — обновите его во внешней системе."
            confirmLabel="Сменить"
            confirmColor="orange"
            onConfirm={() =>
              m.rotate.mutate(ep.id, {
                onSuccess: () => {
                  setReveal(true);
                  notifySuccess('Секрет обновлён');
                },
              })
            }
          >
            Сменить
          </ConfirmButton>
        </Group>

        <CopyField
          label="Входящие события (смена статуса, отмена) принимаем по адресу"
          value={ep.inbound_url}
          size="sm"
        />
        <Anchor component="button" type="button" size="sm" onClick={() => setShowCurl((s) => !s)} ta="left">
          {showCurl ? 'Скрыть пример запроса' : 'Пример входящего запроса (curl)'}
        </Anchor>
        {showCurl && (
          <Stack gap="xs">
            <SegmentedControl
              size="xs"
              value={kind}
              onChange={(v) => setKind(v as typeof kind)}
              data={[
                { value: 'cancelled', label: 'Отмена бронирования' },
                { value: 'status_changed', label: 'Смена статуса' },
              ]}
            />
            {!shownSecret && (
              <Alert p="xs" color="gray">
                <Text size="xs">Нажмите «Показать секрет», чтобы подставить его в пример.</Text>
              </Alert>
            )}
            <CodeBlock
              code={buildInboundCurl({
                inboundUrl: ep.inbound_url,
                secret: shownSecret ?? '<SECRET>',
                kind,
              })}
            />
            <Text size="xs" c="dimmed">
              Подпись: <code>sha256=hex(HMAC_SHA256(secret, timestamp + "." + body))</code>. Повтор с тем же
              <code> X-Webhook-Id</code>/<code>event_id</code> вернёт сохранённый результат без повторного
              действия; запрос старше 5 минут или с неверной подписью — 401.
            </Text>
          </Stack>
        )}
      </Stack>
    </Card>
  );
}

function EndpointFormView({
  initial,
  saving,
  onCancel,
  onSubmit,
}: {
  initial: EndpointForm;
  saving: boolean;
  onCancel: () => void;
  onSubmit: (v: EndpointForm) => void;
}) {
  const [v, setV] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const errors = submitted ? validateEndpoint(v) : {};
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setSubmitted(true);
        if (Object.keys(validateEndpoint(v)).length === 0) onSubmit(v);
      }}
    >
      <Stack>
        <TextInput
          label="Название"
          value={v.name}
          onChange={(e) => {
            const name = e.currentTarget.value;
            setV((s) => ({ ...s, name }));
          }}
          error={errors.name}
          required
        />
        <TextInput
          label="URL для вебхуков"
          placeholder="https://crm.example.com/webhooks/bookings"
          value={v.url}
          onChange={(e) => {
            const url = e.currentTarget.value;
            setV((s) => ({ ...s, url }));
          }}
          error={errors.url}
          required
        />
        <Group gap="xs">
          {MOCK_URLS.map((u) => (
            <Button
              key={u.url}
              size="compact-xs"
              variant="light"
              onClick={() => setV((s) => ({ ...s, url: u.url }))}
            >
              {u.label}
            </Button>
          ))}
        </Group>
        <Checkbox.Group
          label="События"
          value={v.event_types}
          onChange={(vals) => setV((s) => ({ ...s, event_types: vals as WebhookEventType[] }))}
          error={errors.event_types}
        >
          <Group mt={6}>
            {WEBHOOK_EVENT_TYPES.map((t) => (
              <Checkbox key={t} value={t} label={`${EVENT_LABEL[t]} (${t})`} />
            ))}
          </Group>
        </Checkbox.Group>
        <Switch
          label="Активно"
          checked={v.is_active}
          onChange={(e) => {
            const is_active = e.currentTarget.checked;
            setV((s) => ({ ...s, is_active }));
          }}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onCancel}>
            Отмена
          </Button>
          <Button type="submit" loading={saving}>
            Сохранить
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
