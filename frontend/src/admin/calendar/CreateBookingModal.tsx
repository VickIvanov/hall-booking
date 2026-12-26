import { useMemo, useState, type FormEvent } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  Divider,
  Grid,
  Group,
  Loader,
  Modal,
  NumberInput,
  Paper,
  SegmentedControl,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import type { HallDto, QuoteBody, SeriesConflict } from '@hb/shared';
import { errorMessage, isApiError } from '../../api/client';
import { formatDateTime, todayIn } from '../../lib/format';
import { useBookingMutations, useLiveQuote } from '../api/bookings';
import { notifySuccess } from '../components/notify';
import { PriceBreakdownView, StaleQuote } from '../components/PriceBreakdownView';
import { useNow } from '../lib/useNow';
import { fromDateString } from './dayRange';
import { localMinutesToIso } from './layout';
import { SlotPicker } from './SlotPicker';
import { useSlotOptions, type SlotValue } from './slotOptions';
import { phoneError } from '../lib/phone';

export interface CreateBookingInitial {
  hallId: string | null;
  date: string;
  start: number | null;
}

export function CreateBookingModal({
  bid,
  tz,
  halls,
  initial,
  onClose,
}: {
  bid: string;
  tz: string;
  halls: readonly HallDto[];
  initial: CreateBookingInitial | null;
  onClose: () => void;
}) {
  return (
    <Modal opened={initial !== null} onClose={onClose} title="Новое бронирование" size="xl" centered>
      {initial && <CreateBookingForm bid={bid} tz={tz} halls={halls} initial={initial} onDone={onClose} />}
    </Modal>
  );
}

function CreateBookingForm({
  bid,
  tz,
  halls,
  initial,
  onDone,
}: {
  bid: string;
  tz: string;
  halls: readonly HallDto[];
  initial: CreateBookingInitial;
  onDone: () => void;
}) {
  const now = useNow();
  const [slot, setSlot] = useState<SlotValue>({ ...initial, duration: null });
  const options = useSlotOptions(bid, tz, halls, slot, { now });
  // Duration defaults to the shortest valid one until the user picks another.
  const slotValue = options.value;

  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [comment, setComment] = useState('');
  const [promo, setPromo] = useState('');
  const [status, setStatus] = useState<'confirmed' | 'pending'>('confirmed');
  const [payment, setPayment] = useState<'unpaid' | 'paid'>('unpaid');
  const [repeat, setRepeat] = useState(false);
  const [count, setCount] = useState<number | string>(4);
  const [allOrNothing, setAllOrNothing] = useState(false);
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<SeriesConflict[] | null>(null);
  const m = useBookingMutations(bid);

  const times = useMemo(() => {
    if (slotValue.start === null || slotValue.duration === null) return null;
    return {
      starts_at: localMinutesToIso(slotValue.date, slotValue.start, tz),
      ends_at: localMinutesToIso(slotValue.date, slotValue.start + slotValue.duration, tz),
    };
  }, [slotValue, tz]);

  const quoteBody: QuoteBody | null =
    slotValue.hallId && times && !options.problem
      ? { hall_id: slotValue.hallId, ...times, ...(promo.trim() ? { promo_code: promo.trim() } : {}) }
      : null;
  const { quote, stale } = useLiveQuote(bid, quoteBody);

  const phoneErr = touched ? phoneError(phone) : null;
  const nameErr = touched && !name.trim() ? 'Укажите имя клиента' : null;
  const busy = m.create.isPending || m.createSeries.isPending;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setServerError(null);
    setConflicts(null);
    if (!times || !slotValue.hallId || options.problem || phoneError(phone) || !name.trim()) return;
    const client = {
      client_name: name.trim(),
      client_phone: phone,
      comment: comment.trim() || null,
    };
    try {
      if (repeat) {
        const res = await m.createSeries.mutateAsync({
          hall_id: slotValue.hallId,
          first_starts_at: times.starts_at,
          duration_min: slotValue.duration!,
          count: Number(count) || 2,
          interval_weeks: 1,
          all_or_nothing: allOrNothing,
          ...client,
        });
        if (res.conflicts.length > 0) {
          setConflicts(res.conflicts);
          notifySuccess(
            `Создано ${res.created.length} из ${res.created.length + res.conflicts.length}`,
            'Регулярное бронирование',
          );
          return;
        }
        notifySuccess(`Создано бронирований: ${res.created.length}`, 'Регулярное бронирование');
      } else {
        await m.create.mutateAsync({
          hall_id: slotValue.hallId,
          ...times,
          ...client,
          ...(promo.trim() ? { promo_code: promo.trim() } : {}),
          status,
          payment_status: payment,
        });
        notifySuccess('Бронирование создано');
      }
      onDone();
    } catch (err) {
      if (isApiError(err, 'SLOT_TAKEN'))
        setServerError('Это время уже занято другим бронированием. Выберите другое время.');
      else if (isApiError(err) && err.status === 409 && repeat) {
        const details = err.details as { conflicts?: SeriesConflict[] } | undefined;
        setConflicts(details?.conflicts ?? []);
        setServerError('Серия не создана: есть конфликты (включён режим «всё или ничего»).');
      } else setServerError(errorMessage(err));
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <Grid gutter="lg">
        <Grid.Col span={{ base: 12, sm: 7 }}>
          <Stack gap="sm">
            <SlotPicker
              halls={halls}
              value={slotValue}
              onChange={setSlot}
              options={options}
              // Past days have no bookable time (slot options drop past starts) — do not offer them at all.
              minDate={fromDateString(todayIn(tz, now))}
            />
            <Divider label="Клиент" labelPosition="left" />
            <Group grow align="flex-start">
              <TextInput
                label="Телефон"
                placeholder="+7 999 123-45-67"
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.currentTarget.value)}
                error={phoneErr}
                required
              />
              <TextInput
                label="Имя"
                placeholder="Анна"
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
                error={nameErr}
                required
              />
            </Group>
            <Textarea
              label="Комментарий"
              autosize
              minRows={1}
              value={comment}
              onChange={(e) => setComment(e.currentTarget.value)}
            />
            <Switch
              label="Повторять каждую неделю"
              checked={repeat}
              onChange={(e) => setRepeat(e.currentTarget.checked)}
            />
            <Collapse in={repeat}>
              <Group align="flex-end">
                <NumberInput label="Сколько раз" min={2} max={52} value={count} onChange={setCount} w={140} />
                <Checkbox
                  label="Всё или ничего"
                  description="Не создавать серию, если хотя бы одна дата занята"
                  checked={allOrNothing}
                  onChange={(e) => setAllOrNothing(e.currentTarget.checked)}
                />
              </Group>
            </Collapse>
            {!repeat && (
              // Stacked full-width controls: side by side they clip «Ожидает» / «Оплачено» on phones.
              <Stack gap="xs" data-testid="status-payment">
                <Stack gap={4}>
                  <Text size="sm" fw={500}>
                    Статус
                  </Text>
                  <SegmentedControl
                    fullWidth
                    aria-label="Статус"
                    value={status}
                    onChange={(v) => setStatus(v as typeof status)}
                    data={[
                      { value: 'confirmed', label: 'Подтверждено' },
                      { value: 'pending', label: 'Ожидает' },
                    ]}
                  />
                </Stack>
                <Stack gap={4}>
                  <Text size="sm" fw={500}>
                    Оплата
                  </Text>
                  <SegmentedControl
                    fullWidth
                    aria-label="Оплата"
                    value={payment}
                    onChange={(v) => setPayment(v as typeof payment)}
                    data={[
                      { value: 'unpaid', label: 'Не оплачено' },
                      { value: 'paid', label: 'Оплачено' },
                    ]}
                  />
                </Stack>
              </Stack>
            )}
          </Stack>
        </Grid.Col>
        <Grid.Col span={{ base: 12, sm: 5 }}>
          <Paper withBorder p="md" bg="gray.0">
            <Stack gap="sm">
              <Group justify="space-between">
                <Text fw={600}>Стоимость</Text>
                {stale && <Loader size="xs" aria-label="Пересчитываем" data-testid="quote-loading" />}
              </Group>
              {!repeat && (
                <TextInput
                  label="Промокод"
                  placeholder="Необязательно"
                  value={promo}
                  onChange={(e) => setPromo(e.currentTarget.value.toUpperCase())}
                  error={(!stale && quote.data?.promo_error) || undefined}
                  size="sm"
                />
              )}
              {quoteBody === null ? (
                <Text size="sm" c="dimmed">
                  Выберите зал, время и длительность — цена посчитается автоматически
                </Text>
              ) : quote.error && !stale ? (
                <Text size="sm" c="red">
                  {errorMessage(quote.error)}
                </Text>
              ) : quote.data ? (
                <StaleQuote stale={stale}>
                  <PriceBreakdownView breakdown={quote.data.breakdown} tz={tz} />
                </StaleQuote>
              ) : (
                <Text size="sm" c="dimmed">
                  Считаем…
                </Text>
              )}
              {repeat && quote.data && (
                <Text size="xs" c="dimmed">
                  Цена указана за одно занятие; каждое занятие серии тарифицируется отдельно.
                </Text>
              )}
            </Stack>
          </Paper>
        </Grid.Col>
      </Grid>

      {serverError && (
        <Alert color="red" mt="md" data-testid="create-error">
          {serverError}
        </Alert>
      )}
      {conflicts && conflicts.length > 0 && (
        <Alert color="orange" mt="md" title="Не удалось забронировать даты">
          <Stack gap={2}>
            {conflicts.map((c) => (
              <Text size="sm" key={c.starts_at}>
                {formatDateTime(c.starts_at, tz)} — {c.message}
              </Text>
            ))}
          </Stack>
        </Alert>
      )}

      <Group justify="flex-end" mt="lg">
        <Button variant="default" onClick={onDone}>
          {conflicts && !serverError ? 'Готово' : 'Отмена'}
        </Button>
        {!(conflicts && !serverError) && (
          <Button type="submit" loading={busy}>
            {repeat ? 'Создать серию' : 'Забронировать'}
          </Button>
        )}
      </Group>
    </form>
  );
}
