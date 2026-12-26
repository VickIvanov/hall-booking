import { useMemo, useState, type ReactNode } from 'react';
import {
  Alert,
  Box,
  Button,
  Center,
  Drawer,
  Grid,
  Group,
  Loader,
  Paper,
  Skeleton,
  Stack,
  Text,
  Title,
} from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { IconCalendarOff, IconMapPin } from '@tabler/icons-react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import type { HallAvailability, MyBookingDto, PublicBusinessDto, PublicHallDto } from '@hb/shared';
import { errorMessage, isApiError } from '../api/client';
import { dayjs } from '../lib/dayjs';
import { formatRub, formatTime, todayIn } from '../lib/format';
import { clientApi, clientKeys } from './api';
import { BookingPanel } from './booking/BookingPanel';
import { BookingSuccess } from './booking/BookingSuccess';
import { DayPicker } from './booking/DayPicker';
import { HallPicker } from './booking/HallPicker';
import { SlotGrid } from './booking/SlotGrid';
import {
  applySlotClick,
  changeCount,
  estimatePrice,
  formatDuration,
  minSlots,
  nightContinuation,
  resolveSelection,
  selectionRange,
  type Selection,
  type SlotRules,
} from './booking/slots';
import classes from './booking/booking.module.css';
import { CancelPolicyText } from './CancelPolicyText';
import { locationLabel } from './text';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AVAILABILITY_REFRESH_MS = 60_000;

/** Public booking page /b/:slug — halls, date, availability grid with prices, select, confirm. */
export function BusinessPage() {
  const { slug = '' } = useParams();
  const businessQuery = useQuery({
    queryKey: clientKeys.business(slug),
    queryFn: () => clientApi.business(slug),
  });

  if (businessQuery.isPending) {
    return (
      <Stack>
        <Skeleton h={36} w="60%" />
        <Skeleton h={72} />
        <Skeleton h={240} />
      </Stack>
    );
  }
  if (businessQuery.isError) {
    if (isApiError(businessQuery.error, 'NOT_FOUND')) {
      return (
        <Center py="xl">
          <Stack align="center" gap="xs" ta="center">
            <Title order={2}>Страница не найдена</Title>
            <Text c="dimmed">Проверьте ссылку — такой студии нет или она не принимает бронирования.</Text>
            <Button component={Link} to="/" variant="light">
              На главную
            </Button>
          </Stack>
        </Center>
      );
    }
    return (
      <Alert color="red" title="Не удалось загрузить страницу">
        <Stack gap="xs" align="flex-start">
          {errorMessage(businessQuery.error)}
          <Button size="xs" variant="light" onClick={() => void businessQuery.refetch()}>
            Повторить
          </Button>
        </Stack>
      </Alert>
    );
  }
  return <BookingFlow business={businessQuery.data} />;
}

function BookingFlow({ business }: { business: PublicBusinessDto }) {
  const tz = business.timezone;
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const isDesktop = useMediaQuery('(min-width: 62em)');
  const today = todayIn(tz);

  const dateParam = params.get('date');
  const date = dateParam && DATE_RE.test(dateParam) && dateParam >= today ? dateParam : today;
  const hall: PublicHallDto | undefined =
    business.halls.find((h) => h.id === params.get('hall')) ?? business.halls[0];

  // A selection belongs to a (hall, date); switching either drops it.
  const [picked, setPicked] = useState<{ hallId: string; date: string; sel: Selection } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [booked, setBooked] = useState<MyBookingDto | null>(null);

  const availabilityQuery = useQuery({
    queryKey: clientKeys.availability(business.slug, date),
    queryFn: () => clientApi.availability(business.slug, date),
    refetchInterval: AVAILABILITY_REFRESH_MS,
    enabled: business.halls.length > 0,
  });
  const byHall = useMemo(() => {
    const data = availabilityQuery.data;
    return data ? new Map<string, HallAvailability>(data.halls.map((h) => [h.hall_id, h])) : undefined;
  }, [availabilityQuery.data]);

  const hallAvailability = hall ? byHall?.get(hall.id) : undefined;
  const daySlots = useMemo(() => hallAvailability?.slots ?? [], [hallAvailability]);

  // A hall open until 24:00 may continue after midnight (next day from 00:00): load the next day too, so a
  // late booking can end after midnight (e.g. 23:00–01:00) — the server and pricing support it.
  const nextDate = dayjs(date, 'YYYY-MM-DD').add(1, 'day').format('YYYY-MM-DD');
  const lastDaySlot = daySlots[daySlots.length - 1];
  const runsToMidnight =
    lastDaySlot !== undefined &&
    Date.parse(lastDaySlot.ends_at) === dayjs.tz(nextDate, 'YYYY-MM-DD', tz).valueOf();
  const nextAvailabilityQuery = useQuery({
    queryKey: clientKeys.availability(business.slug, nextDate),
    queryFn: () => clientApi.availability(business.slug, nextDate),
    refetchInterval: AVAILABILITY_REFRESH_MS,
    enabled: runsToMidnight,
  });
  const nextDaySlots = useMemo(
    () =>
      runsToMidnight && hall
        ? (nextAvailabilityQuery.data?.halls.find((h) => h.hall_id === hall.id)?.slots ?? [])
        : [],
    [runsToMidnight, hall, nextAvailabilityQuery.data],
  );
  const slots = useMemo(
    () => [...daySlots, ...nightContinuation(daySlots, nextDaySlots)],
    [daySlots, nextDaySlots],
  );
  const rules = useMemo<SlotRules | null>(
    () =>
      hall
        ? {
            stepMin: hall.slot_step_min,
            minDurationMin: hall.min_duration_min,
            startableCount: daySlots.length,
          }
        : null,
    [hall, daySlots.length],
  );
  const selection = picked && hall && picked.hallId === hall.id && picked.date === date ? picked.sel : null;
  const resolved = rules ? resolveSelection(slots, selection, rules) : null;
  const range = rules ? selectionRange(slots, selection, rules) : null;
  const estimate = rules ? estimatePrice(slots, selection, rules) : null;

  const updateParams = (next: { date?: string; hall?: string }) => {
    const p = new URLSearchParams(params);
    if (next.date) p.set('date', next.date);
    if (next.hall) p.set('hall', next.hall);
    setParams(p, { replace: true });
    setPicked(null);
    setDrawerOpen(false);
  };

  const setSelection = (sel: Selection | null) => {
    if (!hall) return;
    setPicked(sel ? { hallId: hall.id, date, sel } : null);
    if (!sel) setDrawerOpen(false);
  };

  const onSlotTaken = () => {
    notifications.show({
      color: 'orange',
      title: 'Время уже занято',
      message: 'Пока вы выбирали, это время забронировали. Расписание обновлено — выберите другое.',
    });
    setSelection(null);
    void queryClient.invalidateQueries({ queryKey: clientKeys.availability(business.slug, date) });
    void queryClient.invalidateQueries({ queryKey: clientKeys.availability(business.slug, nextDate) });
  };

  const onBooked = (booking: MyBookingDto) => {
    setDrawerOpen(false);
    setPicked(null);
    setBooked(booking);
    window.scrollTo({ top: 0 });
  };

  if (booked) {
    const bookedHall = business.halls.find((h) => h.id === booked.hall.id);
    const bookedLocation = business.locations.find((l) => l.id === bookedHall?.location_id);
    return (
      <BookingSuccess
        booking={booked}
        location={
          bookedLocation && (business.locations.length > 1 || bookedLocation.address)
            ? locationLabel(bookedLocation)
            : null
        }
        cancelPolicyHours={business.cancel_policy_hours}
        onBookMore={() => setBooked(null)}
      />
    );
  }

  const panel =
    hall && rules && range && resolved && selection ? (
      <BookingPanel
        business={business}
        hall={hall}
        range={range}
        estimate={estimate}
        canDecrease={resolved.count > minSlots(rules)}
        canIncrease={resolved.count < resolved.maxCount}
        onDecrease={() => setSelection(changeCount(slots, selection, -1, rules))}
        onIncrease={() => setSelection(changeCount(slots, selection, 1, rules))}
        onBooked={onBooked}
        onSlotTaken={onSlotTaken}
      />
    ) : null;

  const schedule = (
    <Stack gap="lg">
      <BusinessHeader business={business} />
      {business.halls.length === 0 ? (
        <Alert color="gray" icon={<IconCalendarOff size={18} />}>
          Онлайн-бронирование пока недоступно: нет открытых залов.
        </Alert>
      ) : (
        <>
          <Section title="Зал">
            <HallPicker
              halls={business.halls}
              availability={byHall}
              value={hall?.id ?? null}
              onChange={(id) => updateParams({ hall: id })}
              locations={business.locations}
            />
          </Section>
          <Section title="Дата">
            <DayPicker value={date} today={today} onChange={(d) => updateParams({ date: d })} />
          </Section>
          <Section
            title="Время"
            hint={
              hall
                ? `Нажмите на время начала, затем — на последний нужный слот. Минимум ${formatDuration(hall.min_duration_min)}.`
                : undefined
            }
            busy={availabilityQuery.isFetching && !availabilityQuery.isPending}
          >
            {availabilityQuery.isPending ? (
              <Skeleton h={180} />
            ) : availabilityQuery.isError ? (
              <Alert color="red" title="Не удалось загрузить расписание">
                <Stack gap="xs" align="flex-start">
                  {errorMessage(availabilityQuery.error)}
                  <Button size="xs" variant="light" onClick={() => void availabilityQuery.refetch()}>
                    Повторить
                  </Button>
                </Stack>
              </Alert>
            ) : !hallAvailability || hallAvailability.open.length === 0 ? (
              <EmptyDay text="В этот день зал не работает. Выберите другую дату." />
            ) : !daySlots.some((s) => s.available) ? (
              <EmptyDay text="На эту дату свободного времени нет. Попробуйте другой день или зал." />
            ) : (
              rules && (
                <SlotGrid
                  slots={slots}
                  busy={hallAvailability.busy}
                  nightFrom={slots.length > daySlots.length ? daySlots.length : undefined}
                  rules={rules}
                  selection={selection}
                  timezone={tz}
                  onSlotClick={(i) => setSelection(applySlotClick(slots, selection, i, rules))}
                />
              )
            )}
          </Section>
        </>
      )}
    </Stack>
  );

  if (isDesktop) {
    return (
      <Grid gutter="lg">
        <Grid.Col span={7}>{schedule}</Grid.Col>
        <Grid.Col span={5}>
          <Paper withBorder p="md" pos="sticky" top={16}>
            {panel ?? (
              <Text c="dimmed" size="sm" ta="center" py="lg">
                Выберите зал, дату и время — здесь появится стоимость
              </Text>
            )}
          </Paper>
        </Grid.Col>
      </Grid>
    );
  }

  return (
    <>
      {schedule}
      {panel && range && (
        <Box className={classes.bottomBar} mt="md" data-testid="selection-bar">
          <Group justify="space-between" wrap="nowrap" gap="sm">
            <div>
              <Text fw={600} size="sm">
                {formatTime(range.starts_at, tz)}–{formatTime(range.ends_at, tz)} ·{' '}
                {formatDuration(range.minutes)}
              </Text>
              {estimate != null && (
                <Text size="sm" c="dimmed">
                  ≈ {formatRub(estimate)}
                </Text>
              )}
            </div>
            <Button onClick={() => setDrawerOpen(true)}>Продолжить</Button>
          </Group>
        </Box>
      )}
      <Drawer
        opened={drawerOpen && panel !== null}
        onClose={() => setDrawerOpen(false)}
        position="bottom"
        size="auto"
        title="Бронирование"
        styles={{
          content: {
            maxHeight: '92dvh',
            borderTopLeftRadius: 'var(--mantine-radius-lg)',
            borderTopRightRadius: 'var(--mantine-radius-lg)',
          },
        }}
      >
        {panel}
      </Drawer>
    </>
  );
}

function BusinessHeader({ business }: { business: PublicBusinessDto }) {
  return (
    <Stack gap={4}>
      <Title order={1} fz={{ base: 26, sm: 32 }}>
        {business.name}
      </Title>
      {business.locations
        .filter((l) => l.address)
        .map((l) => (
          <Group key={l.id} gap={4} c="dimmed" wrap="nowrap">
            <IconMapPin size={14} style={{ flexShrink: 0 }} />
            <Text size="sm">
              {business.locations.length > 1 ? `${l.name}: ` : ''}
              {l.address}
            </Text>
          </Group>
        ))}
      <Text size="xs" c="dimmed">
        <CancelPolicyText hours={business.cancel_policy_hours} />
      </Text>
    </Stack>
  );
}

function Section(props: { title: string; hint?: string; busy?: boolean; children: ReactNode }) {
  return (
    <Stack gap={6} component="section" aria-label={props.title}>
      <Group gap="xs">
        <Text fw={700}>{props.title}</Text>
        {props.busy && <Loader size={12} aria-label="Обновление" />}
      </Group>
      {props.hint && (
        <Text size="xs" c="dimmed" mt={-4}>
          {props.hint}
        </Text>
      )}
      {props.children}
    </Stack>
  );
}

function EmptyDay({ text }: { text: string }) {
  return (
    <Paper withBorder p="lg" ta="center" bg="gray.0">
      <Stack align="center" gap="xs">
        <IconCalendarOff size={28} color="var(--mantine-color-gray-5)" />
        <Text c="dimmed" size="sm">
          {text}
        </Text>
      </Stack>
    </Paper>
  );
}
