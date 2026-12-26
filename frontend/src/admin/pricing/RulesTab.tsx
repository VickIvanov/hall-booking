import { useMemo, useState } from 'react';
import {
  ActionIcon,
  Badge,
  Button,
  Chip,
  Group,
  Modal,
  NumberInput,
  Paper,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconPencil, IconPlus, IconTrash } from '@tabler/icons-react';
import type { HallDto, PriceRuleDto } from '@hb/shared';
import { formatRub, WEEKDAYS_SHORT } from '../../lib/format';
import { usePriceRuleMutations, usePriceRules } from '../api/pricing';
import { ConfirmButton } from '../components/ConfirmButton';
import { MoneyInput } from '../components/MoneyInput';
import { notifySuccess } from '../components/notify';
import { EmptyState, QueryState } from '../components/QueryState';
import { timeOptions } from '../lib/workingHours';
import {
  emptyRuleForm,
  formatWeekdays,
  formToRuleBody,
  ruleToForm,
  validateRuleForm,
  type RuleFormValues,
} from './ruleForm';
import { rateMatrix } from './rateMatrix';

const FROM_OPTIONS = timeOptions(30);
const TO_OPTIONS = timeOptions(30, { includeEnd: true }).slice(1);

export function RulesTab({ bid, halls }: { bid: string; halls: readonly HallDto[] }) {
  const rules = usePriceRules(bid);
  const m = usePriceRuleMutations(bid);
  const [hallFilter, setHallFilter] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; values: RuleFormValues } | null>(null);
  const hallName = (id: string | null) => (id ? (halls.find((h) => h.id === id)?.name ?? '—') : 'Все залы');

  const visible = useMemo(
    () =>
      (rules.data ?? [])
        .filter((r) => !hallFilter || r.hall_id === null || r.hall_id === hallFilter)
        .sort(
          (a, b) =>
            Number(b.hall_id !== null) - Number(a.hall_id !== null) ||
            b.priority - a.priority ||
            a.time_from.localeCompare(b.time_from),
        ),
    [rules.data, hallFilter],
  );
  const previewHall = halls.find((h) => h.id === hallFilter) ?? halls[0];
  // Phones: cards instead of a wide table, so price and the edit/delete actions are not scrolled off-screen.
  const isPhone = useMediaQuery('(max-width: 47.99em)');
  const ruleActions = (r: PriceRuleDto) => (
    <Group gap={4} wrap="nowrap" justify="flex-end">
      <Tooltip label="Изменить">
        <ActionIcon
          variant="subtle"
          aria-label="Изменить тариф"
          onClick={() => setEditing({ id: r.id, values: ruleToForm(r) })}
        >
          <IconPencil size={16} />
        </ActionIcon>
      </Tooltip>
      <DeleteRule
        onConfirm={() => m.remove.mutate(r.id, { onSuccess: () => notifySuccess('Тариф удалён') })}
      />
    </Group>
  );
  const ruleHall = (r: PriceRuleDto) =>
    r.hall_id ? (
      hallName(r.hall_id)
    ) : (
      <Badge variant="light" color="gray">
        Все залы
      </Badge>
    );

  return (
    <Stack>
      <Group justify="space-between">
        <Select
          aria-label="Фильтр по залу"
          placeholder="Все залы"
          data={halls.map((h) => ({ value: h.id, label: h.name }))}
          value={hallFilter}
          onChange={setHallFilter}
          clearable
          w={240}
        />
        <Button
          leftSection={<IconPlus size={16} />}
          onClick={() => setEditing({ id: null, values: emptyRuleForm(hallFilter) })}
        >
          Добавить тариф
        </Button>
      </Group>
      <Text size="sm" c="dimmed">
        Тариф задаёт цену часа для дней недели и интервала времени. Если тарифы пересекаются, побеждает тариф
        конкретного зала, затем — с большим приоритетом. Где тарифа нет — действует базовая цена зала.
        Бронирование, попадающее в несколько тарифов, считается по частям.
      </Text>

      <QueryState isPending={rules.isPending} error={rules.error} onRetry={() => void rules.refetch()}>
        {visible.length === 0 ? (
          <EmptyState
            title="Тарифов пока нет"
            description="Сейчас все залы считаются по базовой цене. Добавьте, например, вечерний или выходной тариф."
          />
        ) : isPhone ? (
          <Stack gap="xs">
            {visible.map((r) => (
              <Paper key={r.id} withBorder p="sm" data-testid="rule-card">
                <Group justify="space-between" wrap="nowrap" align="flex-start" gap="xs">
                  <Stack gap={2} style={{ minWidth: 0 }}>
                    <Text fw={600}>
                      {r.name || (
                        <Text span c="dimmed">
                          Без названия
                        </Text>
                      )}
                    </Text>
                    <Text size="sm" fw={600}>
                      {formatRub(r.price_per_hour)} / час
                    </Text>
                  </Stack>
                  {ruleActions(r)}
                </Group>
                <Group gap={6} mt={4} wrap="wrap">
                  <Text size="sm" c="dimmed" component="div">
                    {ruleHall(r)}
                  </Text>
                  <Text size="sm" c="dimmed">
                    {formatWeekdays(r.weekdays)}, {r.time_from}–{r.time_to} · приоритет {r.priority}
                  </Text>
                </Group>
              </Paper>
            ))}
          </Stack>
        ) : (
          <Table.ScrollContainer minWidth={720}>
            <Table striped highlightOnHover verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Тариф</Table.Th>
                  <Table.Th>Зал</Table.Th>
                  <Table.Th>Дни</Table.Th>
                  <Table.Th>Время</Table.Th>
                  <Table.Th ta="right">Цена / час</Table.Th>
                  <Table.Th ta="right">Приоритет</Table.Th>
                  <Table.Th w={90} />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {visible.map((r) => (
                  <Table.Tr key={r.id}>
                    <Table.Td>{r.name || <Text c="dimmed">Без названия</Text>}</Table.Td>
                    <Table.Td>{ruleHall(r)}</Table.Td>
                    <Table.Td>{formatWeekdays(r.weekdays)}</Table.Td>
                    <Table.Td>
                      {r.time_from}–{r.time_to}
                    </Table.Td>
                    <Table.Td ta="right" fw={600}>
                      {formatRub(r.price_per_hour)}
                    </Table.Td>
                    <Table.Td ta="right">{r.priority}</Table.Td>
                    <Table.Td>{ruleActions(r)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>

      {previewHall && rules.data && <RateMatrixView hall={previewHall} rules={rules.data} />}

      <RuleModal
        halls={halls}
        editing={editing}
        onClose={() => setEditing(null)}
        saving={m.create.isPending || m.update.isPending}
        onSubmit={(id, values) => {
          const body = formToRuleBody(values);
          const onSuccess = () => {
            notifySuccess(id ? 'Тариф обновлён' : 'Тариф добавлен');
            setEditing(null);
          };
          if (id) m.update.mutate({ id, body }, { onSuccess });
          else m.create.mutate(body, { onSuccess });
        }}
      />
    </Stack>
  );
}

function DeleteRule({ onConfirm }: { onConfirm: () => void }) {
  return (
    <ConfirmButton
      variant="subtle"
      color="red"
      size="compact-sm"
      px={6}
      aria-label="Удалить тариф"
      title="Удалить тариф?"
      message="Уже созданные бронирования сохранят свою цену."
      confirmLabel="Удалить"
      onConfirm={onConfirm}
    >
      <IconTrash size={16} />
    </ConfirmButton>
  );
}

function RuleModal({
  halls,
  editing,
  onClose,
  onSubmit,
  saving,
}: {
  halls: readonly HallDto[];
  editing: { id: string | null; values: RuleFormValues } | null;
  onClose: () => void;
  onSubmit: (id: string | null, values: RuleFormValues) => void;
  saving: boolean;
}) {
  return (
    <Modal
      opened={editing !== null}
      onClose={onClose}
      title={editing?.id ? 'Изменить тариф' : 'Новый тариф'}
      size="lg"
      centered
    >
      {editing && (
        <RuleForm
          key={editing.id ?? 'new'}
          halls={halls}
          initial={editing.values}
          saving={saving}
          onCancel={onClose}
          onSubmit={(v) => onSubmit(editing.id, v)}
        />
      )}
    </Modal>
  );
}

export function RuleForm({
  halls,
  initial,
  saving,
  onCancel,
  onSubmit,
}: {
  halls: readonly HallDto[];
  initial: RuleFormValues;
  saving: boolean;
  onCancel: () => void;
  onSubmit: (values: RuleFormValues) => void;
}) {
  const [v, setV] = useState<RuleFormValues>(initial);
  const [submitted, setSubmitted] = useState(false);
  const errors = submitted ? validateRuleForm(v) : {};
  const set = <K extends keyof RuleFormValues>(k: K, value: RuleFormValues[K]) =>
    setV((s) => ({ ...s, [k]: value }));

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setSubmitted(true);
        if (Object.keys(validateRuleForm(v)).length === 0) onSubmit(v);
      }}
    >
      <Stack>
        <TextInput
          label="Название"
          placeholder="Например, «Вечер будней»"
          value={v.name}
          onChange={(e) => set('name', e.currentTarget.value)}
          error={errors.name}
        />
        <Select
          label="Зал"
          data={[{ value: '', label: 'Все залы' }, ...halls.map((h) => ({ value: h.id, label: h.name }))]}
          value={v.hall_id ?? ''}
          onChange={(val) => set('hall_id', val ? val : null)}
          allowDeselect={false}
        />
        <Stack gap={4}>
          <Group justify="space-between">
            <Text size="sm" fw={500}>
              Дни недели
            </Text>
            <Group gap={4}>
              <Button size="compact-xs" variant="subtle" onClick={() => set('weekdays', [1, 2, 3, 4, 5])}>
                Будни
              </Button>
              <Button size="compact-xs" variant="subtle" onClick={() => set('weekdays', [6, 7])}>
                Выходные
              </Button>
              <Button
                size="compact-xs"
                variant="subtle"
                onClick={() => set('weekdays', [1, 2, 3, 4, 5, 6, 7])}
              >
                Все
              </Button>
            </Group>
          </Group>
          <Chip.Group
            multiple
            value={v.weekdays.map(String)}
            onChange={(vals) => set('weekdays', vals.map(Number))}
          >
            <Group gap={6}>
              {WEEKDAYS_SHORT.map((label, i) => (
                <Chip key={label} value={String(i + 1)} size="sm">
                  {label}
                </Chip>
              ))}
            </Group>
          </Chip.Group>
          {errors.weekdays && (
            <Text size="xs" c="red">
              {errors.weekdays}
            </Text>
          )}
        </Stack>
        <Group grow align="flex-start">
          <Select
            label="С"
            data={FROM_OPTIONS}
            value={v.time_from}
            onChange={(val) => val && set('time_from', val)}
            searchable
            allowDeselect={false}
          />
          <Select
            label="До"
            data={TO_OPTIONS}
            value={v.time_to}
            onChange={(val) => val && set('time_to', val)}
            searchable
            allowDeselect={false}
            error={errors.time_to}
          />
        </Group>
        <Group grow align="flex-start">
          <MoneyInput
            label="Цена за час"
            value={v.price_per_hour}
            onChange={(val) => set('price_per_hour', val)}
            error={errors.price_per_hour}
            required
          />
          <NumberInput
            label="Приоритет"
            description="Больше — важнее при пересечении"
            value={v.priority}
            onChange={(val) => set('priority', typeof val === 'number' ? val : '')}
            allowDecimal={false}
          />
        </Group>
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

function RateMatrixView({ hall, rules }: { hall: HallDto; rules: readonly PriceRuleDto[] }) {
  const { hours, rows } = useMemo(() => rateMatrix(hall, rules), [hall, rules]);
  const rates = rows.flat().flatMap((c) => (c.rate === null ? [] : [c.rate]));
  const min = Math.min(...rates);
  const max = Math.max(...rates);
  const shade = (rate: number) => {
    if (max === min) return 'var(--mantine-color-indigo-0)';
    const t = (rate - min) / (max - min);
    const step = Math.round(t * 3); // indigo-0 … indigo-3 keeps dark text readable
    return `var(--mantine-color-indigo-${step})`;
  };
  if (hours.length === 0) return null;
  return (
    <Paper withBorder p="md">
      <Stack gap="xs">
        <div>
          <Title order={5}>Сетка цен: {hall.name}</Title>
          <Text size="xs" c="dimmed">
            Цена часа по дням недели (время местное). Выберите зал в фильтре выше, чтобы посмотреть другой.
            Штриховка — зал закрыт.
          </Text>
        </div>
        <Table.ScrollContainer minWidth={560}>
          <Table withColumnBorders fz="xs" verticalSpacing={2} horizontalSpacing={6}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th w={60} />
                {WEEKDAYS_SHORT.map((d) => (
                  <Table.Th key={d} ta="center">
                    {d}
                  </Table.Th>
                ))}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {hours.map((h, i) => (
                <Table.Tr key={h}>
                  <Table.Td c="dimmed">{String(h).padStart(2, '0')}:00</Table.Td>
                  {rows[i]!.map((cell, d) => (
                    <Table.Td
                      key={d}
                      ta="center"
                      title={
                        cell.rule
                          ? (cell.rule.name ?? 'Тариф')
                          : cell.rate === null
                            ? 'Закрыто'
                            : 'Базовая цена'
                      }
                      style={{
                        background:
                          cell.rate === null
                            ? 'repeating-linear-gradient(-45deg, var(--mantine-color-gray-1), var(--mantine-color-gray-1) 3px, transparent 3px, transparent 6px)'
                            : shade(cell.rate),
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {cell.rate === null ? '' : Math.round(cell.rate / 100)}
                    </Table.Td>
                  ))}
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
        <Text size="xs" c="dimmed">
          Значения в рублях за час, на начало каждого часа.
        </Text>
      </Stack>
    </Paper>
  );
}
