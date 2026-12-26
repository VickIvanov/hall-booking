import { Button, Group, Paper, Stack, Text, ThemeIcon, Title } from '@mantine/core';
import { IconCheck } from '@tabler/icons-react';
import { Link } from 'react-router-dom';
import type { MyBookingDto } from '@hb/shared';
import { formatDate, formatRub, formatTime } from '../../lib/format';
import { CancelPolicyText } from '../CancelPolicyText';
import { capitalize } from '../text';

interface BookingSuccessProps {
  booking: MyBookingDto;
  cancelPolicyHours: number;
  onBookMore(): void;
}

export function BookingSuccess({ booking, cancelPolicyHours, onBookMore }: BookingSuccessProps) {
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
          <Text fw={700} size="lg">
            {formatRub(booking.total_price)}
          </Text>
        </Stack>
        <Text size="sm" c="dimmed">
          Бронирование подтверждено. <CancelPolicyText hours={cancelPolicyHours} />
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
