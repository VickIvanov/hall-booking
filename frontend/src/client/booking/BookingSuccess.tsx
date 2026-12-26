import { Button, Group, Paper, Stack, Text, ThemeIcon, Title } from '@mantine/core';
import { IconCheck, IconMapPin } from '@tabler/icons-react';
import { Link } from 'react-router-dom';
import type { MyBookingDto } from '@hb/shared';
import { formatDate, formatRub, formatTime } from '../../lib/format';
import { CancelPolicyText } from '../CancelPolicyText';
import { cancelDeadlinePassed, capitalize } from '../text';

interface BookingSuccessProps {
  booking: MyBookingDto;
  cancelPolicyHours: number;
  onBookMore(): void;
  /** Where the hall is («Вторая локация, ул. 1»), when known. */
  location?: string | null;
}

export function BookingSuccess({ booking, cancelPolicyHours, onBookMore, location }: BookingSuccessProps) {
  const tz = booking.business.timezone;
  return (
    <Paper withBorder p="xl" maw={480} mx="auto" ta="center" data-testid="booking-success">
      <Stack align="center" gap="md">
        <ThemeIcon size={64} radius="xl" color="green">
          <IconCheck size={36} />
        </ThemeIcon>
        <Title order={2}>Зал забронирован</Title>
        <Stack gap={2}>
          <Text fw={600}>
            {booking.business.name} · {booking.hall.name}
          </Text>
          <Text>
            {capitalize(formatDate(booking.starts_at, tz))}, {formatTime(booking.starts_at, tz)}–
            {formatTime(booking.ends_at, tz)}
          </Text>
          {location && (
            <Group gap={4} justify="center" wrap="nowrap" c="dimmed" data-testid="success-location">
              <IconMapPin size={14} style={{ flexShrink: 0 }} />
              <Text size="sm">{location}</Text>
            </Group>
          )}
          <Text fw={700} size="lg">
            {formatRub(booking.total_price)}
          </Text>
        </Stack>
        <Text size="sm" c="dimmed">
          Бронирование подтверждено.{' '}
          {cancelDeadlinePassed(booking.starts_at, cancelPolicyHours) ? (
            <Text span c="orange.8" size="sm" data-testid="no-online-cancel">
              Отменить его онлайн уже нельзя — до начала меньше, чем требует правило студии; для отмены
              обратитесь в студию.
            </Text>
          ) : (
            <CancelPolicyText hours={cancelPolicyHours} />
          )}
        </Text>
        <Group justify="center" gap="sm">
          <Button component={Link} to="/me">
            Мои бронирования
          </Button>
          <Button variant="default" onClick={onBookMore}>
            Забронировать ещё
          </Button>
        </Group>
      </Stack>
    </Paper>
  );
}
