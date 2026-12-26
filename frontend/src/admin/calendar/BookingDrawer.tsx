import { useState, type ReactNode } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Divider,
  Drawer,
  Group,
  Loader,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import { IconArrowsMove, IconBan, IconCheck, IconPencil, IconRepeat } from '@tabler/icons-react';
import type { BookingDto, HallDto, PaymentStatus, QuoteBody } from '@hb/shared';
import { CANCELLED_BY_LABEL, PAYMENT_LABEL, SOURCE_LABEL, STATUS_COLOR, STATUS_LABEL } from './labels';
import { errorMessage, isApiError } from '../../api/client';
import { formatDate, formatDateTime, formatRub, formatTime, todayIn } from '../../lib/format';
import { dayjs } from '../../lib/dayjs';
import { useBookingMutations, useLiveQuote } from '../api/bookings';
import { ConfirmButton } from '../components/ConfirmButton';
import { notifyError, notifySuccess } from '../components/notify';
import { PriceBreakdownView, StaleQuote } from '../components/PriceBreakdownView';
import { useNow } from '../lib/useNow';
import { fromDateString } from './dayRange';
import { formatDuration, isoToLocalMinutes, localMinutesToIso } from './layout';
import { SlotPicker } from './SlotPicker';
import { useSlotOptions, type SlotValue } from './slotOptions';
import { phoneError } from '../lib/phone';
import { formatPhone } from '../../lib/phone';

type Mode = 'view' | 'move' | 'edit';

/** Booking details with move / edit / cancel / payment actions. Every write sends `version` (optimistic lock). */
export function BookingDrawer({
  bid,
  tz,
  halls,
  booking,
  onClose,
  onChanged,
}: {
  bid: string;
  tz: string;
  halls: readonly HallDto[];
  booking: BookingDto | null;
  onClose: () => void;
  onChanged: (b: BookingDto) => void;
}) {
  return (
    <Drawer
      opened={booking !== null}
      onClose={onClose}
      position="right"
      size="md"
      title={<Text fw={600}>Бронирование</Text>}
    >
      {booking && (
        <BookingDetails
          key={booking.id}
          bid={bid}
          tz={tz}
          halls={halls}
          booking={booking}
          onChanged={onChanged}
          onClose={onClose}
        />
      )}
    </Drawer>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Group justify="space-between" align="flex-start" wrap="nowrap" gap="md">
      <Text size="sm" c="dimmed" style={{ flexShrink: 0 }}>
        {label}
      </Text>
      <Text size="sm" ta="right" component="div">
        {children}
      </Text>
    </Group>
  );
}

function BookingDetails({
  bid,
  tz,
  halls,
  booking,
  onChanged,
  onClose,
}: {
  bid: string;
  tz: string;
  halls: readonly HallDto[];
  booking: BookingDto;
  onChanged: (b: BookingDto) => void;
  onClose: () => void;
}) {
  const m = useBookingMutations(bid);
  const [mode, setMode] = useState<Mode>('view');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const hall = halls.find((h) => h.id === booking.hall_id);
  const cancelled = booking.status === 'cancelled';
  const duration = dayjs(booking.ends_at).diff(dayjs(booking.starts_at), 'minute');

  const handleError = (err: unknown) => {
    if (isApiError(err, 'VERSION_CONFLICT'))
      setError('Бронирование только что изменили в другом месте — данные обновлены, повторите действие.');
    else if (isApiError(err, 'SLOT_TAKEN')) setError('Это время уже занято другим бронированием.');
    else setError(errorMessage(err));
  };
  const done = (b: BookingDto, message: string) => {
    setError(null);
    setMode('view');
    onChanged(b);
    notifySuccess(message);
  };

  const setPayment = (payment_status: PaymentStatus) =>
    m.payment.mutate(
      { id: booking.id, payment_status, version: booking.version },
      { onSuccess: (b) => done(b, `Статус оплаты: ${PAYMENT_LABEL[b.payment_status].toLowerCase()}`) },
    );
  const confirm = () =>
    m.update.mutate(
      { id: booking.id, status: 'confirmed', version: booking.version },
      { onSuccess: (b) => done(b, 'Бронирование подтверждено'), onError: handleError },
    );
  const cancel = () =>
    m.cancel.mutate(
      { id: booking.id, version: booking.version, ...(reason.trim() ? { reason: reason.trim() } : {}) },
      { onSuccess: (b) => done(b, 'Бронирование отменено, время освобождено') },
    );
  const cancelSeries = () =>
    m.cancelSeries.mutate(
      { id: booking.series_id!, reason: reason.trim() || undefined },
      {
        onSuccess: (res) => {
          notifySuccess(`Отменено бронирований серии: ${res.cancelled.length}`);
          onClose();
        },
      },
    );

  return (
    <Stack gap="md">
      <Stack gap={4}>
        <Group gap="xs">
          <Badge color={STATUS_COLOR[booking.status]} variant="light">
            {STATUS_LABEL[booking.status]}
          </Badge>
          <Badge
            color={
              booking.payment_status === 'paid'
                ? 'teal'
                : booking.payment_status === 'refunded'
                  ? 'grape'
                  : 'gray'
            }
            variant="outline"
          >
            {PAYMENT_LABEL[booking.payment_status]}
          </Badge>
          {booking.series_id && (
            <Badge variant="outline" color="blue" leftSection={<IconRepeat size={12} />}>
              Серия
            </Badge>
          )}
        </Group>
        <Text size="xl" fw={700}>
          {booking.client_name}
        </Text>
        <Anchor href={`tel:${booking.client_phone}`} size="sm" data-testid="drawer-phone">
          {formatPhone(booking.client_phone)}
        </Anchor>
      </Stack>

      <Stack gap={6}>
        <Row label="Зал">{hall?.name ?? '—'}</Row>
        <Row label="Дата">{formatDate(booking.starts_at, tz)}</Row>
        <Row label="Время">
          {formatTime(booking.starts_at, tz)}–{formatTime(booking.ends_at, tz)} ({formatDuration(duration)})
        </Row>
        <Row label="Стоимость">
          <Text fw={600} span>
            {formatRub(booking.total_price)}
          </Text>
        </Row>
        <Row label="Источник">{SOURCE_LABEL[booking.source]}</Row>
        {booking.external_ref && <Row label="Внешний ID">{booking.external_ref}</Row>}
        {booking.comment && <Row label="Комментарий">{booking.comment}</Row>}
        <Row label="Создано">{formatDateTime(booking.created_at, tz)}</Row>
        {cancelled && booking.cancelled_at && (
          <Row label="Отменено">
            {formatDateTime(booking.cancelled_at, tz)}
            {booking.cancelled_by && ` ${CANCELLED_BY_LABEL[booking.cancelled_by]}`}
            {booking.cancel_reason && (
              <Text size="xs" c="dimmed">
                {booking.cancel_reason}
              </Text>
            )}
          </Row>
        )}
      </Stack>

      {error && (
        <Alert color="red" withCloseButton onClose={() => setError(null)} data-testid="booking-error">
          {error}
        </Alert>
      )}

      {!cancelled && mode === 'view' && (
        <>
          <Stack gap={4}>
            <Text size="sm" fw={500}>
              Оплата
            </Text>
            <SegmentedControl
              fullWidth
              value={booking.payment_status}
              onChange={(v) => v !== booking.payment_status && setPayment(v as PaymentStatus)}
              disabled={m.payment.isPending}
              data={(['unpaid', 'paid', 'refunded'] as const).map((p) => ({
                value: p,
                label: PAYMENT_LABEL[p],
                // A refund only makes sense for money that was actually paid.
                disabled: p === 'refunded' && booking.payment_status === 'unpaid',
              }))}
            />
            {booking.payment_status === 'unpaid' && (
              <Text size="xs" c="dimmed">
                Возврат можно отметить только после оплаты
              </Text>
            )}
          </Stack>
          {/* Full labels at any drawer width: «Подтвердить» on its own row, move / edit side by side (they used to
              share one row with it and were clipped to «Подтверд» / «Перенест» at 1280 px). */}
          <Stack gap="xs" data-testid="booking-actions">
            {booking.status === 'pending' && (
              <Button
                fullWidth
                leftSection={<IconCheck size={16} />}
                color="teal"
                onClick={confirm}
                loading={m.update.isPending}
              >
                Подтвердить
              </Button>
            )}
            <SimpleGrid cols={2} spacing="xs">
              <Button
                variant="light"
                leftSection={<IconArrowsMove size={16} />}
                onClick={() => setMode('move')}
              >
                Перенести
              </Button>
              <Button variant="light" leftSection={<IconPencil size={16} />} onClick={() => setMode('edit')}>
                Изменить
              </Button>
            </SimpleGrid>
          </Stack>
          <ConfirmButton
            color="red"
            variant="subtle"
            leftSection={<IconBan size={16} />}
            loading={m.cancel.isPending}
            title="Отменить бронирование?"
            confirmLabel="Отменить бронирование"
            message={
              <Stack gap="xs">
                <Text size="sm">Время освободится и станет доступно для бронирования.</Text>
                <Textarea
                  label="Причина (необязательно)"
                  value={reason}
                  onChange={(e) => setReason(e.currentTarget.value)}
                  autosize
                  minRows={2}
                />
              </Stack>
            }
            onConfirm={cancel}
          >
            Отменить бронирование
          </ConfirmButton>
          {booking.series_id && (
            <ConfirmButton
              color="red"
              variant="subtle"
              size="xs"
              leftSection={<IconRepeat size={14} />}
              loading={m.cancelSeries.isPending}
              title="Отменить всю серию?"
              confirmLabel="Отменить серию"
              message="Будут отменены все будущие бронирования этой серии."
              onConfirm={cancelSeries}
            >
              Отменить все будущие занятия серии
            </ConfirmButton>
          )}
        </>
      )}

      {mode === 'move' && (
        <MoveForm
          bid={bid}
          tz={tz}
          halls={halls}
          booking={booking}
          onCancel={() => setMode('view')}
          onSaved={(b) => done(b, 'Бронирование перенесено')}
          onError={handleError}
        />
      )}
      {mode === 'edit' && (
        <EditForm
          bid={bid}
          booking={booking}
          onCancel={() => setMode('view')}
          onSaved={(b) => done(b, 'Изменения сохранены')}
          onError={handleError}
        />
      )}

      {mode !== 'move' && (
        <>
          <Divider label="Расчёт стоимости" labelPosition="left" />
          <PriceBreakdownView breakdown={booking.price_breakdown} tz={tz} />
        </>
      )}
    </Stack>
  );
}

function MoveForm({
  bid,
  tz,
  halls,
  booking,
  onCancel,
  onSaved,
  onError,
}: {
  bid: string;
  tz: string;
  halls: readonly HallDto[];
  booking: BookingDto;
  onCancel: () => void;
  onSaved: (b: BookingDto) => void;
  onError: (err: unknown) => void;
}) {
  const now = useNow();
  const date = dayjs(booking.starts_at).tz(tz).format('YYYY-MM-DD');
  const [slot, setSlot] = useState<SlotValue>(() => {
    const start = isoToLocalMinutes(booking.starts_at, date, tz);
    return {
      hallId: booking.hall_id,
      date,
      start,
      duration: isoToLocalMinutes(booking.ends_at, date, tz) - start,
    };
  });
  const options = useSlotOptions(
    bid,
    tz,
    halls.filter((h) => h.is_active || h.id === booking.hall_id),
    slot,
    {
      now,
      excludeBookingId: booking.id,
    },
  );
  const m = useBookingMutations(bid);

  // Live re-quote of the new slot: the server re-prices a moved booking by the tariffs of the new time
  // (keeping the promo code already redeemed by this booking).
  const target = options.value;
  const promo = booking.price_breakdown.promo;
  const quoteBody: QuoteBody | null =
    !options.problem && target.hallId && target.start !== null && target.duration !== null
      ? {
          hall_id: target.hallId,
          starts_at: localMinutesToIso(target.date, target.start, tz),
          ends_at: localMinutesToIso(target.date, target.start + target.duration, tz),
          ...(promo && { promo_code: promo.code }),
        }
      : null;
  const { quote, stale } = useLiveQuote(bid, quoteBody);
  const quoteIsCurrent =
    quote.data !== undefined &&
    quoteBody !== null &&
    quote.data.hall_id === quoteBody.hall_id &&
    Date.parse(quote.data.starts_at) === Date.parse(quoteBody.starts_at) &&
    Date.parse(quote.data.ends_at) === Date.parse(quoteBody.ends_at);
  const newPrice = quoteIsCurrent ? quote.data : undefined;

  const save = () => {
    if (options.problem || slot.start === null || slot.duration === null || !slot.hallId) return;
    m.update.mutate(
      {
        id: booking.id,
        version: booking.version,
        hall_id: slot.hallId,
        starts_at: localMinutesToIso(slot.date, slot.start, tz),
        ends_at: localMinutesToIso(slot.date, slot.start + slot.duration, tz),
      },
      { onSuccess: onSaved, onError },
    );
  };

  return (
    <Stack gap="sm">
      <Text fw={600}>Перенос</Text>
      <SlotPicker
        halls={halls.filter((h) => h.is_active || h.id === booking.hall_id)}
        value={slot}
        onChange={setSlot}
        options={options}
        // A booking can only be moved to today or later (the business's «today», not the browser's).
        minDate={fromDateString(todayIn(tz, now))}
      />
      <Text size="xs" c="dimmed">
        При переносе стоимость пересчитывается по тарифам нового времени.
      </Text>
      <Group justify="space-between" wrap="nowrap" data-testid="move-quote">
        <Text size="sm">
          Новая стоимость:{' '}
          {newPrice ? (
            <b>{formatRub(newPrice.total)}</b>
          ) : quote.error && quoteBody ? (
            <Text span c="red" size="sm">
              {errorMessage(quote.error)}
            </Text>
          ) : (
            <Text span c="dimmed" size="sm">
              {quoteBody ? 'считаем…' : '—'}
            </Text>
          )}
        </Text>
        <Group gap={6} wrap="nowrap">
          {stale && <Loader size="xs" aria-label="Пересчитываем" data-testid="quote-loading" />}
          <Text size="sm" c="dimmed" style={{ whiteSpace: 'nowrap' }}>
            было {formatRub(booking.total_price)}
          </Text>
        </Group>
      </Group>
      {newPrice?.promo_error && promo && (
        <Text size="xs" c="dimmed">
          Промокод {promo.code} уже применён к этому бронированию и сохранится после переноса — итог может
          отличаться от расчёта.
        </Text>
      )}
      <Group justify="flex-end">
        <Button variant="default" onClick={onCancel}>
          Назад
        </Button>
        <Button onClick={save} loading={m.update.isPending} disabled={!!options.problem}>
          Перенести
        </Button>
      </Group>
      <Divider
        label={newPrice ? 'Расчёт стоимости (новое время)' : 'Расчёт стоимости'}
        labelPosition="left"
      />
      <div data-testid="move-breakdown">
        <StaleQuote stale={stale && quoteBody !== null}>
          <PriceBreakdownView breakdown={newPrice ? newPrice.breakdown : booking.price_breakdown} tz={tz} />
        </StaleQuote>
      </div>
    </Stack>
  );
}

function EditForm({
  bid,
  booking,
  onCancel,
  onSaved,
  onError,
}: {
  bid: string;
  booking: BookingDto;
  onCancel: () => void;
  onSaved: (b: BookingDto) => void;
  onError: (err: unknown) => void;
}) {
  const m = useBookingMutations(bid);
  const [name, setName] = useState(booking.client_name);
  const [phone, setPhone] = useState(booking.client_phone);
  const [comment, setComment] = useState(booking.comment ?? '');
  const phoneErr = phoneError(phone);

  const save = () => {
    if (!name.trim() || phoneErr) {
      notifyError('Проверьте имя и телефон');
      return;
    }
    m.update.mutate(
      {
        id: booking.id,
        version: booking.version,
        client_name: name.trim(),
        client_phone: phone,
        comment: comment.trim() || null,
      },
      { onSuccess: onSaved, onError },
    );
  };

  return (
    <Stack gap="sm">
      <Text fw={600}>Данные клиента</Text>
      <TextInput
        label="Имя"
        value={name}
        onChange={(e) => setName(e.currentTarget.value)}
        error={!name.trim() && 'Укажите имя'}
      />
      <TextInput
        label="Телефон"
        value={phone}
        onChange={(e) => setPhone(e.currentTarget.value)}
        error={phoneErr}
      />
      <Textarea
        label="Комментарий"
        value={comment}
        onChange={(e) => setComment(e.currentTarget.value)}
        autosize
        minRows={2}
      />
      <Group justify="flex-end">
        <Button variant="default" onClick={onCancel}>
          Назад
        </Button>
        <Button onClick={save} loading={m.update.isPending}>
          Сохранить
        </Button>
      </Group>
    </Stack>
  );
}
