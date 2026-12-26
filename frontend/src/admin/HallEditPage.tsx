import { useMemo, useState } from 'react';
import {
  Alert,
  Anchor,
  Button,
  Grid,
  Group,
  Modal,
  NumberInput,
  Paper,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { IconArrowLeft, IconTrash } from '@tabler/icons-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { errorMessage, isApiError } from '../api/client';
import { useHallMutations, useHalls } from './api/halls';
import { useLocations } from './api/business';
import { MoneyInput } from './components/MoneyInput';
import { notifyError, notifySuccess } from './components/notify';
import { QueryState } from './components/QueryState';
import { WorkingHoursEditor } from './halls/WorkingHoursEditor';
import {
  emptyHallForm,
  formToCreateBody,
  formToUpdateBody,
  hallToForm,
  SLOT_STEPS,
  validateHallForm,
  type HallFormValues,
  type SlotStepValue,
} from './halls/hallForm';
import {
  fromWeekSchedule,
  presetSchedule,
  scheduleHasErrors,
  toWeekSchedule,
  type WeekSchedule,
} from './lib/workingHours';
import { useBid } from './useBid';
import { ConfirmButton } from './components/ConfirmButton';
import { countUpcomingBookings, deactivateWarning } from './halls/deactivate';

export function HallEditPage() {
  const bid = useBid();
  const { hallId } = useParams();
  const isNew = hallId === 'new';
  const halls = useHalls(bid);
  const locations = useLocations(bid);
  const hall = useMemo(() => halls.data?.find((h) => h.id === hallId), [halls.data, hallId]);

  if (!isNew && !halls.isPending && !halls.error && !hall) {
    return (
      <Alert color="yellow" title="Зал не найден">
        <Anchor component={Link} to={`/admin/${bid}/halls`}>
          Вернуться к списку залов
        </Anchor>
      </Alert>
    );
  }

  return (
    <QueryState
      isPending={(!isNew && halls.isPending) || locations.isPending}
      error={halls.error ?? locations.error}
      onRetry={() => void halls.refetch()}
    >
      <HallForm
        key={hall?.id ?? 'new'}
        bid={bid}
        hallId={isNew ? null : (hall?.id ?? null)}
        initial={hall ? hallToForm(hall) : emptyHallForm(locations.data?.[0]?.id ?? null)}
        initialSchedule={hall ? toWeekSchedule(hall.working_hours) : presetSchedule('daily-9-23')}
        locations={(locations.data ?? []).map((l) => ({ value: l.id, label: l.name }))}
      />
    </QueryState>
  );
}

function HallForm({
  bid,
  hallId,
  initial,
  initialSchedule,
  locations,
}: {
  bid: string;
  hallId: string | null;
  initial: HallFormValues;
  initialSchedule: WeekSchedule;
  locations: { value: string; label: string }[];
}) {
  const navigate = useNavigate();
  const m = useHallMutations(bid);
  const form = useForm<HallFormValues>({ initialValues: initial, validate: validateHallForm });
  const [schedule, setSchedule] = useState<WeekSchedule>(initialSchedule);
  const [scheduleDirty, setScheduleDirty] = useState(false);
  const saving = m.create.isPending || m.update.isPending || m.putWorkingHours.isPending;

  // Deactivation of a hall with upcoming bookings asks first; `null` count = the check failed.
  const [deactivateCheck, setDeactivateCheck] = useState<{
    count: number | null;
    values: HallFormValues;
  } | null>(null);
  const [checking, setChecking] = useState(false);

  const save = async (values: HallFormValues) => {
    try {
      if (hallId === null) {
        const created = await m.create.mutateAsync({
          ...formToCreateBody(values),
          working_hours: fromWeekSchedule(schedule),
        });
        notifySuccess(`Зал «${created.name}» создан`);
        navigate(`/admin/${bid}/halls`, { replace: true });
      } else {
        await m.update.mutateAsync({ id: hallId, ...formToUpdateBody(values) });
        if (scheduleDirty)
          await m.putWorkingHours.mutateAsync({ id: hallId, intervals: fromWeekSchedule(schedule) });
        form.resetDirty();
        setScheduleDirty(false);
        notifySuccess('Изменения сохранены');
      }
    } catch {
      /* toast shown by the mutation cache */
    }
  };

  const submit = form.onSubmit(async (values) => {
    if (scheduleHasErrors(schedule)) {
      notifyError('Исправьте ошибки в часах работы');
      return;
    }
    if (hallId !== null && initial.is_active && !values.is_active) {
      setChecking(true);
      let count: number | null;
      try {
        count = await countUpcomingBookings(bid, hallId);
      } catch {
        count = null;
      } finally {
        setChecking(false);
      }
      if (count !== 0) {
        setDeactivateCheck({ count, values });
        return;
      }
    }
    await save(values);
  });

  const remove = () =>
    m.remove.mutate(hallId!, {
      onSuccess: () => {
        notifySuccess('Зал удалён');
        navigate(`/admin/${bid}/halls`, { replace: true });
      },
      onError: (err) => {
        if (isApiError(err, 'HAS_DEPENDENTS'))
          notifyError('У зала есть бронирования — вместо удаления выключите «Активен»');
        else notifyError(errorMessage(err));
      },
    });

  return (
    <form onSubmit={submit} noValidate>
      <Modal
        opened={deactivateCheck !== null}
        onClose={() => setDeactivateCheck(null)}
        title="Выключить зал?"
        centered
      >
        <Stack>
          <Text size="sm" data-testid="deactivate-warning">
            {deactivateWarning(deactivateCheck?.count ?? null)}
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setDeactivateCheck(null)}>
              Отмена
            </Button>
            <Button
              color="orange"
              onClick={() => {
                const values = deactivateCheck!.values;
                setDeactivateCheck(null);
                void save(values);
              }}
            >
              Выключить и сохранить
            </Button>
          </Group>
        </Stack>
      </Modal>
      <Group justify="space-between" mb="lg">
        <Group gap="xs">
          <Button
            component={Link}
            to={`/admin/${bid}/halls`}
            variant="subtle"
            px={6}
            aria-label="Назад к залам"
          >
            <IconArrowLeft size={18} />
          </Button>
          <Title order={2}>{hallId ? initial.name || 'Зал' : 'Новый зал'}</Title>
        </Group>
        <Group gap="xs">
          {hallId && (
            <ConfirmButton
              variant="subtle"
              color="red"
              leftSection={<IconTrash size={16} />}
              loading={m.remove.isPending}
              title="Удалить зал?"
              message="Зал без бронирований будет удалён. Если у зала есть бронирования — выключите «Активен», чтобы история сохранилась."
              confirmLabel="Удалить"
              onConfirm={remove}
            >
              Удалить
            </ConfirmButton>
          )}
        </Group>
      </Group>

      <Grid gutter="lg">
        <Grid.Col span={{ base: 12, md: 5 }}>
          <Paper withBorder p="md">
            <Stack>
              <Title order={4}>Параметры</Title>
              <TextInput
                label="Название"
                required
                placeholder="Большой зал"
                {...form.getInputProps('name')}
              />
              {locations.length > 1 && (
                <Select
                  label="Локация"
                  data={locations}
                  allowDeselect={false}
                  {...form.getInputProps('location_id')}
                />
              )}
              <Textarea
                label="Описание"
                placeholder="Зеркала, станок, звук…"
                autosize
                minRows={2}
                {...form.getInputProps('description')}
              />
              <Group grow>
                <NumberInput
                  label="Вместимость, чел."
                  min={1}
                  allowDecimal={false}
                  {...form.getInputProps('capacity')}
                />
                <NumberInput
                  label="Площадь, м²"
                  min={1}
                  decimalScale={1}
                  {...form.getInputProps('area_m2')}
                />
              </Group>
              <MoneyInput
                label="Базовая цена за час"
                description="Применяется, когда не подходит ни один тариф"
                required
                value={form.values.base_price_per_hour}
                onChange={(v) => form.setFieldValue('base_price_per_hour', v)}
                error={form.errors.base_price_per_hour}
              />
              <Group grow align="flex-start">
                <Select
                  label="Шаг сетки"
                  description="Начало и длительность кратны шагу"
                  data={SLOT_STEPS.map((s) => ({ value: String(s), label: `${s} мин` }))}
                  value={String(form.values.slot_step_min)}
                  onChange={(v) => v && form.setFieldValue('slot_step_min', Number(v) as SlotStepValue)}
                  allowDeselect={false}
                />
                <NumberInput
                  label="Мин. длительность, мин"
                  description=" "
                  min={5}
                  step={form.values.slot_step_min}
                  allowDecimal={false}
                  {...form.getInputProps('min_duration_min')}
                />
              </Group>
              <NumberInput
                label="Порядок сортировки"
                description="Залы с меньшим числом показываются первыми"
                placeholder="В конце списка"
                allowDecimal={false}
                {...form.getInputProps('sort_order')}
              />
              <Switch
                label="Активен"
                description="Неактивный зал не виден клиентам и недоступен для новых бронирований"
                {...form.getInputProps('is_active', { type: 'checkbox' })}
              />
            </Stack>
          </Paper>
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 7 }}>
          <Paper withBorder p="md">
            <Stack>
              <div>
                <Title order={4}>Часы работы</Title>
                <Text size="sm" c="dimmed">
                  Время местное (часовой пояс бизнеса). Можно задать несколько интервалов в день; выключенный
                  день — выходной.
                </Text>
              </div>
              <WorkingHoursEditor
                value={schedule}
                onChange={(next) => {
                  setSchedule(next);
                  setScheduleDirty(true);
                }}
              />
            </Stack>
          </Paper>
        </Grid.Col>
      </Grid>

      {/* Always reachable: the working-hours editor is long, the button stays at the bottom of the viewport. */}
      <Paper
        withBorder
        shadow="sm"
        p="sm"
        mt="lg"
        pos="sticky"
        bottom={0}
        style={{ zIndex: 10 }}
        data-testid="hall-save-bar"
      >
        <Group justify="flex-end" gap="sm">
          <Text size="xs" c="dimmed" visibleFrom="xs" style={{ flex: 1 }}>
            {hallId ? 'Изменения применяются после сохранения' : 'Зал появится в списке после создания'}
          </Text>
          <Button type="submit" loading={saving || checking}>
            {hallId ? 'Сохранить' : 'Создать зал'}
          </Button>
        </Group>
      </Paper>
    </form>
  );
}
