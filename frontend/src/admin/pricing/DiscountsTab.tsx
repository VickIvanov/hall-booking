import { useState } from 'react';
import {
  ActionIcon,
  Badge,
  Button,
  Group,
  Modal,
  NumberInput,
  Select,
  Stack,
  Table,
  Text,
} from '@mantine/core';
import { IconPencil, IconPlus, IconTrash } from '@tabler/icons-react';
import type { DurationDiscountDto, HallDto } from '@hb/shared';
import { useDiscountMutations, useDurationDiscounts } from '../api/pricing';
import { formatDuration } from '../calendar/layout';
import { ConfirmButton } from '../components/ConfirmButton';
import { notifySuccess } from '../components/notify';
import { EmptyState, QueryState } from '../components/QueryState';
import { validateDiscount, type DiscountForm } from './validators';

export function DiscountsTab({ bid, halls }: { bid: string; halls: readonly HallDto[] }) {
  const discounts = useDurationDiscounts(bid);
  const m = useDiscountMutations(bid);
  const [editing, setEditing] = useState<{ id: string | null; values: DiscountForm } | null>(null);
  const hallName = (id: string | null) => (id ? (halls.find((h) => h.id === id)?.name ?? '—') : null);
  const sorted = [...(discounts.data ?? [])].sort((a, b) => a.min_duration_min - b.min_duration_min);

  const open = (d?: DurationDiscountDto) =>
    setEditing(
      d
        ? { id: d.id, values: { hall_id: d.hall_id, hours: d.min_duration_min / 60, percent: d.percent } }
        : { id: null, values: { hall_id: null, hours: 3, percent: 10 } },
    );

  return (
    <Stack>
      <Group justify="space-between">
        <Text size="sm" c="dimmed" maw={640}>
          Скидка за длительность применяется автоматически, если бронирование не короче указанного времени.
          Действует одна — самая выгодная для клиента.
        </Text>
        <Button leftSection={<IconPlus size={16} />} onClick={() => open()}>
          Добавить скидку
        </Button>
      </Group>
      <QueryState
        isPending={discounts.isPending}
        error={discounts.error}
        onRetry={() => void discounts.refetch()}
      >
        {sorted.length === 0 ? (
          <EmptyState title="Скидок нет" description="Например: от 3 часов — 10%, от 6 часов — 15%." />
        ) : (
          <Table striped verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Длительность</Table.Th>
                <Table.Th>Зал</Table.Th>
                <Table.Th ta="right">Скидка</Table.Th>
                <Table.Th w={90} />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {sorted.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td>от {formatDuration(d.min_duration_min)}</Table.Td>
                  <Table.Td>
                    {hallName(d.hall_id) ?? (
                      <Badge variant="light" color="gray">
                        Все залы
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td ta="right" fw={600}>
                    {d.percent}%
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <ActionIcon variant="subtle" aria-label="Изменить скидку" onClick={() => open(d)}>
                        <IconPencil size={16} />
                      </ActionIcon>
                      <ConfirmButton
                        variant="subtle"
                        color="red"
                        size="compact-sm"
                        px={6}
                        aria-label="Удалить скидку"
                        title="Удалить скидку?"
                        confirmLabel="Удалить"
                        onConfirm={() =>
                          m.remove.mutate(d.id, { onSuccess: () => notifySuccess('Скидка удалена') })
                        }
                      >
                        <IconTrash size={16} />
                      </ConfirmButton>
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>

      <Modal
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Изменить скидку' : 'Новая скидка за длительность'}
        centered
      >
        {editing && (
          <DiscountFormView
            key={editing.id ?? 'new'}
            halls={halls}
            initial={editing.values}
            saving={m.create.isPending || m.update.isPending}
            onCancel={() => setEditing(null)}
            onSubmit={(v) => {
              const body = {
                hall_id: v.hall_id,
                min_duration_min: Math.round(Number(v.hours) * 60),
                percent: Number(v.percent),
              };
              const onSuccess = () => {
                notifySuccess('Скидка сохранена');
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

function DiscountFormView({
  halls,
  initial,
  saving,
  onCancel,
  onSubmit,
}: {
  halls: readonly HallDto[];
  initial: DiscountForm;
  saving: boolean;
  onCancel: () => void;
  onSubmit: (v: DiscountForm) => void;
}) {
  const [v, setV] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const errors = submitted ? validateDiscount(v) : {};
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setSubmitted(true);
        if (Object.keys(validateDiscount(v)).length === 0) onSubmit(v);
      }}
    >
      <Stack>
        <Select
          label="Зал"
          data={[{ value: '', label: 'Все залы' }, ...halls.map((h) => ({ value: h.id, label: h.name }))]}
          value={v.hall_id ?? ''}
          onChange={(val) => setV((s) => ({ ...s, hall_id: val || null }))}
          allowDeselect={false}
        />
        <Group grow align="flex-start">
          <NumberInput
            label="От, часов"
            min={0.5}
            step={0.5}
            decimalScale={2}
            value={v.hours}
            onChange={(val) => setV((s) => ({ ...s, hours: typeof val === 'number' ? val : '' }))}
            error={errors.hours}
          />
          <NumberInput
            label="Скидка, %"
            min={1}
            max={100}
            allowDecimal={false}
            value={v.percent}
            onChange={(val) => setV((s) => ({ ...s, percent: typeof val === 'number' ? val : '' }))}
            error={errors.percent}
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
