import { useMemo, useState } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Chip,
  Group,
  Modal,
  SegmentedControl,
  Skeleton,
  Stack,
  Text,
  Textarea,
  Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconCalendarEvent, IconClock } from '@tabler/icons-react';
import { Link } from 'react-router-dom';
import type { BookingStatus, MyBookingDto, PaymentStatus } from '@hb/shared';
import { errorMessage, isApiError } from '../api/client';
import { useAuth } from '../auth/useAuth';
import { formatDate, formatDateTime, formatRub, formatTime } from '../lib/format';
import { formatPhone } from '../lib/phone';
import { clientApi, clientKeys, type MyBookingsScope } from './api';
import { capitalize } from './text';

const SCOPES: { value: MyBookingsScope; label: string }[] = [
  { value: 'upcoming', label: 'Предстоящие' },
  { value: 'past', label: 'Прошедшие' },
  { value: 'all', label: 'Все' },
];

const STATUS: Record<BookingStatus, { label: string; color: string }> = {
  confirmed: { label: 'Подтверждено', color: 'green' },
  pending: { label: 'Ожидает подтверждения', color: 'yellow' },
  cancelled: { label: 'Отменено', color: 'gray' },
};

const PAYMENT: Record<PaymentStatus, { label: string; color: string }> = {
  unpaid: { label: 'Не оплачено', color: 'orange' },
  paid: { label: 'Оплачено', color: 'teal' },
  refunded: { label: 'Возврат', color: 'gray' },
};

/** /me — the client's bookings across all businesses, with cancellation. */
export function MyBookingsPage() {
  const auth = useAuth();
  const [scope, setScope] = useState<MyBookingsScope>('upcoming');
  const [businessFilter, setBusinessFilter] = useState<string | null>(null);
  const [toCancel, setToCancel] = useState<MyBookingDto | null>(null);
  // Render-stable "now" for the "already started" check (refreshed on remount).
  const [now] = useState(() => Date.now());

  const query = useQuery({
    queryKey: clientKeys.myBookings(scope),
    queryFn: () => clientApi.myBookings(scope),
  });

  const items = useMemo(() => sortForScope(query.data?.items ?? [], scope), [query.data, scope]);
  const businesses = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of items) map.set(b.business.id, b.business.name);
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  }, [items]);
  const activeFilter = businesses.some((b) => b.id === businessFilter) ? businessFilter : null;
  const visible = activeFilter ? items.filter((b) => b.business.id === activeFilter) : items;

  return (
    <Stack gap="md">
      <div>
        <Title order={2}>Мои бронирования</Title>
        {auth.user && (
          <Text size="sm" c="dimmed">
            {auth.user.name ? `${auth.user.name}, ` : ''}
            {formatPhone(auth.user.phone)} · во всех студиях
          </Text>
        )}
      </div>

      <SegmentedControl
        value={scope}
        onChange={(v) => setScope(v as MyBookingsScope)}
        data={SCOPES}
        fullWidth
        aria-label="Период"
      />

      {businesses.length > 1 && (
        <Chip.Group
          multiple={false}
          value={activeFilter ?? 'all'}
          onChange={(v) => setBusinessFilter(v === 'all' ? null : v)}
        >
          <Group gap="xs">
            <Chip value="all" size="sm">
              Все студии
            </Chip>
            {businesses.map((b) => (
              <Chip key={b.id} value={b.id} size="sm">
                {b.name}
              </Chip>
            ))}
          </Group>
        </Chip.Group>
      )}

      {query.isPending ? (
        <Stack>
          <Skeleton h={120} />
          <Skeleton h={120} />
        </Stack>
      ) : query.isError ? (
        <Alert color="red" title="Не удалось загрузить бронирования">
          <Stack gap="xs" align="flex-start">
            {errorMessage(query.error)}
            <Button size="xs" variant="light" onClick={() => void query.refetch()}>
              Повторить
            </Button>
          </Stack>
        </Alert>
      ) : visible.length === 0 ? (
        <Card withBorder padding="xl" ta="center">
          <Stack align="center" gap="xs">
            <IconCalendarEvent size={32} color="var(--mantine-color-gray-5)" />
            <Text c="dimmed">
              {scope === 'upcoming' ? 'Предстоящих бронирований нет' : 'Бронирований пока нет'}
            </Text>
            <Text size="sm" c="dimmed">
              Забронировать зал можно по ссылке студии.
            </Text>
          </Stack>
        </Card>
      ) : (
        <Stack gap="sm">
          {visible.map((b) => (
            <BookingCard key={b.id} booking={b} now={now} onCancel={() => setToCancel(b)} />
          ))}
        </Stack>
      )}

      <CancelModal booking={toCancel} onClose={() => setToCancel(null)} />
    </Stack>
  );
}

function sortForScope(items: MyBookingDto[], scope: MyBookingsScope): MyBookingDto[] {
  const sorted = [...items].sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
  return scope === 'upcoming' ? sorted : sorted.reverse();
}

function BookingCard({ booking, now, onCancel }: { booking: MyBookingDto; now: number; onCancel(): void }) {
  const tz = booking.business.timezone;
  const status = STATUS[booking.status];
  const payment = PAYMENT[booking.payment_status];
  const cancelled = booking.status === 'cancelled';
  return (
    <Card withBorder padding="md" data-testid="my-booking" opacity={cancelled ? 0.7 : 1}>
      <Stack gap={6}>
        <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
          <div>
            <Anchor component={Link} to={`/b/${booking.business.slug}`} fw={700} c="dark">
              {booking.business.name}
            </Anchor>
            <Text size="sm" c="dimmed">
              {booking.hall.name}
            </Text>
          </div>
          <Badge color={status.color} variant="light">
            {status.label}
          </Badge>
        </Group>
        <Group gap={6} wrap="nowrap">
          <IconClock size={16} style={{ flexShrink: 0 }} />
          <Text size="sm" td={cancelled ? 'line-through' : undefined}>
            {capitalize(formatDate(booking.starts_at, tz))}, {formatTime(booking.starts_at, tz)}–
            {formatTime(booking.ends_at, tz)}
          </Text>
        </Group>
        <Group justify="space-between" align="center" wrap="wrap" gap="xs">
          <Group gap="xs">
            <Text fw={600}>{formatRub(booking.total_price)}</Text>
            {!cancelled && (
              <Badge color={payment.color} variant="dot" size="sm">
                {payment.label}
              </Badge>
            )}
          </Group>
          {booking.can_cancel && (
            <Button variant="light" color="red" size="xs" onClick={onCancel}>
              Отменить
            </Button>
          )}
        </Group>
        <CancelHint booking={booking} now={now} />
      </Stack>
    </Card>
  );
}

/** Explains the cancellation rule for this booking. */
function CancelHint({ booking, now }: { booking: MyBookingDto; now: number }) {
  const tz = booking.business.timezone;
  if (booking.status === 'cancelled') {
    return booking.cancelled_at ? (
      <Text size="xs" c="dimmed">
        Отменено {formatDateTime(booking.cancelled_at, tz)}
      </Text>
    ) : null;
  }
  if (booking.can_cancel && booking.cancel_deadline) {
    return (
      <Text size="xs" c="dimmed">
        Отменить можно до {formatDateTime(booking.cancel_deadline, tz)}
      </Text>
    );
  }
  const started = Date.parse(booking.starts_at) <= now;
  if (started) return null;
  return (
    <Text size="xs" c="orange.8">
      Срок онлайн-отмены истёк
      {booking.cancel_deadline ? ` (${formatDateTime(booking.cancel_deadline, tz)})` : ''}. Для отмены
      обратитесь в студию:{' '}
      <Anchor component={Link} to={`/b/${booking.business.slug}`} size="xs" inherit>
        адрес на странице студии
      </Anchor>
      .
    </Text>
  );
}

function CancelModal({ booking, onClose }: { booking: MyBookingDto | null; onClose(): void }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const cancel = useMutation({
    mutationFn: (b: MyBookingDto) =>
      clientApi.cancelMyBooking(b.id, reason.trim() ? { reason: reason.trim() } : {}),
    meta: { silent: true },
    onSuccess: (b) => {
      notifications.show({ color: 'green', message: 'Бронирование отменено, время освобождено' });
      void queryClient.invalidateQueries({ queryKey: clientKeys.myBookings() });
      void queryClient.invalidateQueries({ queryKey: clientKeys.business(b.business.slug) });
      setReason('');
      onClose();
    },
    onError: (err) => {
      // The list may be stale (deadline passed, cancelled elsewhere) — refresh it.
      if (isApiError(err, 'CANCEL_POLICY') || isApiError(err, 'INVALID_TRANSITION'))
        void queryClient.invalidateQueries({ queryKey: clientKeys.myBookings() });
    },
  });
  const close = () => {
    setReason('');
    cancel.reset();
    onClose();
  };
  const tz = booking?.business.timezone ?? 'UTC';
  return (
    <Modal opened={booking !== null} onClose={close} title="Отменить бронирование?" centered>
      {booking && (
        <Stack gap="sm">
          <Text size="sm">
            {booking.business.name} · {booking.hall.name}
            <br />
            {capitalize(formatDate(booking.starts_at, tz))}, {formatTime(booking.starts_at, tz)}–
            {formatTime(booking.ends_at, tz)}
          </Text>
          {booking.payment_status === 'paid' && (
            <Alert color="yellow" p="xs">
              Бронирование оплачено — по возврату средств студия свяжется с вами.
            </Alert>
          )}
          <Textarea
            label="Причина (необязательно)"
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
            maxLength={500}
            autosize
            minRows={2}
          />
          {cancel.isError && (
            <Alert color="red" p="xs">
              {isApiError(cancel.error, 'CANCEL_POLICY')
                ? 'Срок онлайн-отмены уже истёк. Для отмены свяжитесь со студией.'
                : errorMessage(cancel.error)}
            </Alert>
          )}
          <Group justify="flex-end" gap="xs">
            <Button variant="default" onClick={close}>
              Не отменять
            </Button>
            <Button color="red" loading={cancel.isPending} onClick={() => cancel.mutate(booking)}>
              Отменить бронирование
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}
