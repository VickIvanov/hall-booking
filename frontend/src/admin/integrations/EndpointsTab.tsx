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
  IconAlertTriangle,
  IconCheck,
  IconEye,
  IconEyeOff,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconTrash,
  IconWebhook,
} from '@tabler/icons-react';
import {
  WEBHOOK_EVENT_TYPES,
  type EndpointWithSecretDto,
  type IntegrationEndpointDto,
  type WebhookEventType,
} from '@hb/shared';
import { useEndpointMutations, useEndpointSecret, useEndpoints } from '../api/integrations';
import { CodeBlock, CopyField } from '../components/CopyField';
import { ConfirmButton } from '../components/ConfirmButton';
import { notifySuccess } from '../components/notify';
import { EmptyState, QueryState } from '../components/QueryState';
import { buildInboundCurl } from '../lib/curl';
import {
  emptyEndpointForm,
  EVENT_LABEL,
  isMockCrmUrl,
  mockCrmEnv,
  validateEndpoint,
  type EndpointForm,
} from './labels';

export function EndpointsTab({ bid }: { bid: string }) {
  const endpoints = useEndpoints(bid);
  const m = useEndpointMutations(bid);
  const [editing, setEditing] = useState<{ id: string | null; values: EndpointForm } | null>(null);
  const env = mockCrmEnv();
  // Endpoint whose secret / id must be registered in the mock CRM (it only accepts signatures of known secrets).
  const [mockSetup, setMockSetup] = useState<{ id: string; secret: string | null } | null>(null);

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
          onClick={() => setEditing({ id: null, values: emptyEndpointForm(env) })}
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
                <Anchor href={env.uiUrl} target="_blank" rel="noreferrer" size="sm">
                  {env.uiLabel}
                </Anchor>
                . После подключения зарегистрируйте секрет и ID подключения в мок CRM (покажем, как), иначе он
                отклонит вебхуки с ошибкой 401.
              </>
            }
          />
        ) : (
          (endpoints.data ?? []).map((ep) => (
            <EndpointCard
              key={ep.id}
              bid={bid}
              ep={ep}
              onMockSetup={() => setMockSetup({ id: ep.id, secret: null })}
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
                  onSuccess: (created: EndpointWithSecretDto) => {
                    notifySuccess(
                      'Система подключена. Секрет для проверки подписи — в карточке подключения.',
                    );
                    setEditing(null);
                    if (isMockCrmUrl(created.url)) setMockSetup({ id: created.id, secret: created.secret });
                  },
                });
            }}
          />
        )}
      </Modal>

      <Modal
        opened={mockSetup !== null}
        onClose={() => setMockSetup(null)}
        title="Настройте мок CRM"
        size="lg"
        centered
      >
        {mockSetup && (
          <MockCrmSetup
            bid={bid}
            endpointId={mockSetup.id}
            knownSecret={mockSetup.secret}
            onDone={() => setMockSetup(null)}
          />
        )}
      </Modal>
    </Stack>
  );
}

/**
 * The bundled mock CRM accepts a webhook only when one of the secrets registered in it verifies the signature (the
 * seed registers the demo endpoint). A newly connected endpoint has its own secret, so it is registered too: pasted
 * into the mock's settings form, or — when the mock is served by this same deployment — sent there in one click.
 */
function MockCrmSetup({
  bid,
  endpointId,
  knownSecret,
  onDone,
}: {
  bid: string;
  endpointId: string;
  knownSecret: string | null;
  onDone: () => void;
}) {
  const env = mockCrmEnv();
  const fetched = useEndpointSecret(bid, endpointId, knownSecret === null);
  const secret = knownSecret ?? fetched.data?.secret ?? null;
  const [register, setRegister] = useState<
    { state: 'idle' | 'busy' | 'done' } | { state: 'error'; message: string }
  >({ state: 'idle' });
  const registerInMock = async () => {
    if (!secret || !env.sameOrigin) return;
    setRegister({ state: 'busy' });
    try {
      const res = await fetch(`${env.uiUrl}api/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secret, endpoint_id: endpointId }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setRegister({ state: 'done' });
    } catch (err) {
      setRegister({
        state: 'error',
        message: `Мок CRM не ответил (${err instanceof Error ? err.message : String(err)}) — вставьте секрет и ID вручную.`,
      });
    }
  };
  return (
    <Stack data-testid="mock-crm-setup">
      <Text size="sm">
        Мок CRM принимает вебхук, только если его подпись проверяется одним из зарегистрированных в нём
        секретов. Подключений может быть несколько (например, демо-студия и ваш бизнес) — добавьте это:
      </Text>
      {env.sameOrigin && (
        <Group gap="sm">
          <Button
            size="xs"
            onClick={() => void registerInMock()}
            loading={register.state === 'busy'}
            disabled={!secret || register.state === 'done'}
            leftSection={register.state === 'done' ? <IconCheck size={14} /> : undefined}
          >
            {register.state === 'done' ? 'Зарегистрировано в мок CRM' : 'Зарегистрировать в мок CRM'}
          </Button>
          <Text size="xs" c="dimmed">
            или вручную, по шагам ниже
          </Text>
        </Group>
      )}
      {register.state === 'error' && (
        <Alert color="red" p="xs">
          <Text size="sm">{register.message}</Text>
        </Alert>
      )}
      <Stack gap={4} component="ol" style={{ paddingLeft: 20, margin: 0 }}>
        <Text component="li" size="sm">
          Откройте мок CRM:{' '}
          <Anchor href={env.uiUrl} target="_blank" rel="noreferrer" size="sm">
            {env.uiLabel}
          </Anchor>
        </Text>
        <Text component="li" size="sm">
          В блоке «Настройки» вставьте секрет и ID подключения ниже и нажмите «Сохранить» — подключение
          появится в списке, остальные продолжат работать.
        </Text>
        <Text component="li" size="sm">
          Создайте или измените бронирование — событие появится в мок CRM, а в журнале доставок будет
          «Доставлено».
        </Text>
      </Stack>
      <CopyField label="Секрет подключения (secret)" value={secret ?? 'загрузка…'} size="sm" />
      <CopyField label="ID подключения (endpoint_id)" value={endpointId} size="sm" />
      <Alert color="yellow" icon={<IconAlertTriangle size={18} />} p="sm">
        <Text size="sm">
          Мок CRM хранит подключения в памяти: после его перезапуска
          {env.local ? '' : ' (на бесплатном Render — после засыпания сервиса)'} зарегистрируйте подключение
          снова; демо-подключение восстанавливается само. Недоставленные события можно повторить из журнала
          доставок.
        </Text>
      </Alert>
      <Group justify="flex-end">
        <Button onClick={onDone}>Готово</Button>
      </Group>
    </Stack>
  );
}

function EndpointCard({
  bid,
  ep,
  onEdit,
  onMockSetup,
}: {
  bid: string;
  ep: IntegrationEndpointDto;
  onEdit: () => void;
  onMockSetup: () => void;
}) {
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
        {isMockCrmUrl(ep.url) && (
          <Group gap="xs">
            <Text size="xs" c="dimmed">
              Это мок CRM: секрет и ID этого подключения должны быть зарегистрированы в нём, иначе вебхуки
              получат 401.
            </Text>
            <Anchor component="button" type="button" size="xs" onClick={onMockSetup}>
              Как настроить мок CRM
            </Anchor>
          </Group>
        )}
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
  const env = mockCrmEnv();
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
          {env.presets.map((u) => (
            <Button
              key={u.url}
              size="compact-xs"
              variant={v.url.trim() === u.url ? 'filled' : 'light'}
              onClick={() => setV((s) => ({ ...s, url: u.url }))}
            >
              {u.label}
            </Button>
          ))}
        </Group>
        {isMockCrmUrl(v.url) && (
          <Text size="xs" c="dimmed">
            После сохранения покажем секрет и ID — их нужно зарегистрировать в мок CRM (
            <Anchor href={env.uiUrl} target="_blank" rel="noreferrer" size="xs">
              {env.uiLabel}
            </Anchor>
            ).
          </Text>
        )}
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
