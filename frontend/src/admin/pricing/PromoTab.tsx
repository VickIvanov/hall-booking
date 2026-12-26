import { useState } from 'react';
import {
  ActionIcon,
  Badge,
  Button,
  Group,
  Modal,
  NumberInput,
  SegmentedControl,
  Stack,
  Switch,
  Table,
  Text,
  TextInput,
} from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { IconPencil, IconPlus, IconTrash } from '@tabler/icons-react';
import type { PromoCodeDto } from '@hb/shared';
import { formatDate, formatRub } from '../../lib/format';
import { dayjs } from '../../lib/dayjs';
import { usePromoCodes, usePromoMutations } from '../api/pricing';
import { fromDateString, toDateString } from '../calendar/dayRange';
import { ConfirmButton } from '../components/ConfirmButton';
import { MoneyInput } from '../components/MoneyInput';
import { notifySuccess } from '../components/notify';
import { EmptyState, QueryState } from '../components/QueryState';
import { emptyPromoForm, promoFormToBody, promoToForm, validatePromo, type PromoForm } from './validators';

function promoState(p: PromoCodeDto, now: Date): { label: string; color: string } {
  if (!p.is_active) return { label: 'Выключен', color: 'gray' };
  if (p.valid_to && dayjs(p.valid_to).isBefore(now)) return { label: 'Истёк', color: 'gray' };
  if (p.valid_from && dayjs(p.valid_from).isAfter(now)) return { label: 'Ещё не начался', color: 'blue' };
  if (p.max_uses !== null && p.used_count >= p.max_uses) return { label: 'Исчерпан', color: 'orange' };
  return { label: 'Действует', color: 'teal' };
}

export function PromoTab({ bid, tz }: { bid: string; tz: string }) {
  const promos = usePromoCodes(bid);
  const m = usePromoMutations(bid);
  const [editing, setEditing] = useState<{ id: string | null; values: PromoForm } | null>(null);
  const now = new Date();

  return (
    <Stack>
      <Group justify="space-between">
        <Text size="sm" c="dimmed" maw={640}>
          Промокод вводится клиентом при бронировании и применяется после скидки за длительность.
        </Text>
        <Button
          leftSection={<IconPlus size={16} />}
          onClick={() => setEditing({ id: null, values: emptyPromoForm() })}
        >
          Добавить промокод
        </Button>
      </Group>
      <QueryState isPending={promos.isPending} error={promos.error} onRetry={() => void promos.refetch()}>
        {(promos.data ?? []).length === 0 ? (
          <EmptyState
            title="Промокодов нет"
            description="Создайте код со скидкой в процентах или фиксированной суммой."
          />
        ) : (
          <Table.ScrollContainer minWidth={640}>
            <Table striped verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Код</Table.Th>
                  <Table.Th>Скидка</Table.Th>
                  <Table.Th>Период</Table.Th>
                  <Table.Th>Использований</Table.Th>
                  <Table.Th>Статус</Table.Th>
                  <Table.Th w={130} />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(promos.data ?? []).map((p) => {
                  const st = promoState(p, now);
                  return (
                    <Table.Tr key={p.id}>
                      <Table.Td ff="monospace" fw={600}>
                        {p.code}
                      </Table.Td>
                      <Table.Td>{p.percent !== null ? `${p.percent}%` : formatRub(p.amount ?? 0)}</Table.Td>
                      <Table.Td>
                        <Text size="sm">
                          {p.valid_from ? `с ${formatDate(p.valid_from, tz)}` : ''}
                          {p.valid_to
                            ? ` по ${formatDate(dayjs(p.valid_to).subtract(1, 'minute').toISOString(), tz)}`
                            : ''}
                          {!p.valid_from && !p.valid_to && (
                            <Text span c="dimmed">
                              бессрочно
                            </Text>
                          )}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        {p.used_count}
                        {p.max_uses !== null ? ` из ${p.max_uses}` : ''}
                      </Table.Td>
                      <Table.Td>
                        <Badge variant="light" color={st.color}>
                          {st.label}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={4} justify="flex-end" wrap="nowrap">
                          <Switch
                            size="xs"
                            aria-label={`Промокод ${p.code} активен`}
                            checked={p.is_active}
                            onChange={(e) =>
                              m.update.mutate({ id: p.id, body: { is_active: e.currentTarget.checked } })
                            }
                          />
                          <ActionIcon
                            variant="subtle"
                            aria-label="Изменить промокод"
                            onClick={() => setEditing({ id: p.id, values: promoToForm(p, tz) })}
                          >
                            <IconPencil size={16} />
                          </ActionIcon>
                          <ConfirmButton
                            variant="subtle"
                            color="red"
                            size="compact-sm"
                            px={6}
                            aria-label="Удалить промокод"
                            title={`Удалить промокод ${p.code}?`}
                            message="Если код уже использовался, лучше выключить его — история бронирований сохранится."
                            confirmLabel="Удалить"
                            onConfirm={() =>
                              m.remove.mutate(p.id, { onSuccess: () => notifySuccess('Промокод удалён') })
                            }
                          >
                            <IconTrash size={16} />
                          </ConfirmButton>
                        </Group>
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
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Изменить промокод' : 'Новый промокод'}
        centered
      >
        {editing && (
          <PromoFormView
            key={editing.id ?? 'new'}
            initial={editing.values}
            saving={m.create.isPending || m.update.isPending}
            onCancel={() => setEditing(null)}
            onSubmit={(v) => {
              const body = promoFormToBody(v, tz);
              const onSuccess = () => {
                notifySuccess('Промокод сохранён');
                setEditing(null);
              };
              if (editing.id) m.update.mutate({ id: editing.id, body }, { onSuccess });
              else m.create.mutate(body, { onSuccess });
            }}
          />
        )}
      </Modal>
    </Stack>
  );
}

function PromoFormView({
  initial,
  saving,
  onCancel,
  onSubmit,
}: {
  initial: PromoForm;
  saving: boolean;
  onCancel: () => void;
  onSubmit: (v: PromoForm) => void;
}) {
  const [v, setV] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const errors = submitted ? validatePromo(v) : {};
  const set = <K extends keyof PromoForm>(k: K, value: PromoForm[K]) => setV((s) => ({ ...s, [k]: value }));
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setSubmitted(true);
        if (Object.keys(validatePromo(v)).length === 0) onSubmit(v);
      }}
    >
      <Stack>
        <TextInput
          label="Код"
          placeholder="SUMMER10"
          value={v.code}
          onChange={(e) => set('code', e.currentTarget.value.toUpperCase())}
          error={errors.code}
          required
          styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
        />
        <SegmentedControl
          value={v.kind}
          onChange={(k) => set('kind', k as PromoForm['kind'])}
          data={[
            { value: 'percent', label: 'Процент' },
            { value: 'amount', label: 'Сумма' },
          ]}
        />
        {v.kind === 'percent' ? (
          <NumberInput
            label="Скидка, %"
            min={1}
            max={100}
            allowDecimal={false}
            value={v.percent}
            onChange={(val) => set('percent', typeof val === 'number' ? val : '')}
            error={errors.percent}
          />
        ) : (
          <MoneyInput
            label="Скидка, ₽"
            value={v.amount}
            onChange={(val) => set('amount', val)}
            error={errors.amount}
          />
        )}
        <Group grow align="flex-start">
          <DatePickerInput
            label="Действует с"
            placeholder="Сразу"
            clearable
            value={v.valid_from ? fromDateString(v.valid_from) : null}
            onChange={(d) => set('valid_from', d ? toDateString(d) : null)}
          />
          <DatePickerInput
            label="по (включительно)"
            placeholder="Бессрочно"
            clearable
            value={v.valid_to ? fromDateString(v.valid_to) : null}
            onChange={(d) => set('valid_to', d ? toDateString(d) : null)}
            error={errors.valid_to}
          />
        </Group>
        <NumberInput
          label="Лимит использований"
          placeholder="Без лимита"
          min={1}
          allowDecimal={false}
          value={v.max_uses}
          onChange={(val) => set('max_uses', typeof val === 'number' ? val : '')}
          error={errors.max_uses}
        />
        <Switch
          label="Активен"
          checked={v.is_active}
          onChange={(e) => set('is_active', e.currentTarget.checked)}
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
