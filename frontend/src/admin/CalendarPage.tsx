import { useMemo, useState } from 'react';
import { ActionIcon, Badge, Button, Group, MultiSelect, Select, Switch, Text, Tooltip } from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { IconChevronLeft, IconChevronRight, IconPlus, IconBuildingWarehouse } from '@tabler/icons-react';
import { Link, useSearchParams } from 'react-router-dom';
import type { BookingDto } from '@hb/shared';
import { todayIn } from '../lib/format';
import { dayjs } from '../lib/dayjs';
import { useBusiness, useLocations } from './api/business';
import { useHalls } from './api/halls';
import { useBookings } from './api/bookings';
import { EmptyState, QueryState } from './components/QueryState';
import { useNow } from './lib/useNow';
import { DayGrid } from './calendar/DayGrid';
import { BookingDrawer } from './calendar/BookingDrawer';
import { CreateBookingModal, type CreateBookingInitial } from './calendar/CreateBookingModal';
import { dayRange, fromDateString, shiftDate, toDateString } from './calendar/dayRange';
import {
  filterFromParams,
  loadStoredFilter,
  storeFilter,
  visibleHallsFor,
  writeFilterParams,
  type CalendarFilter,
} from './calendar/filters';
import { useBid } from './useBid';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function CalendarPage() {
  const bid = useBid();
  const business = useBusiness(bid);
  const halls = useHalls(bid);
  const tz = business.data?.timezone;

  return (
    <QueryState
      isPending={business.isPending || halls.isPending}
      error={business.error ?? halls.error}
      onRetry={() => {
        void business.refetch();
        void halls.refetch();
      }}
    >
      {tz && halls.data && <CalendarView bid={bid} tz={tz} />}
    </QueryState>
  );
}

function CalendarView({ bid, tz }: { bid: string; tz: string }) {
  const [params, setParams] = useSearchParams();
  const paramDate = params.get('date');
  const date = paramDate && DATE_RE.test(paramDate) ? paramDate : todayIn(tz);
  const setDate = (d: string) =>
    setParams(
      (p) => {
        p.set('date', d);
        return p;
      },
      { replace: true },
    );

  const now = useNow();
  const halls = useHalls(bid);
  const locations = useLocations(bid);
  const [storedFilter] = useState(() => loadStoredFilter(bid));
  const filter = useMemo(() => filterFromParams(params) ?? storedFilter, [params, storedFilter]);
  const setFilter = (next: CalendarFilter) => {
    storeFilter(bid, next);
    setParams((p) => writeFilterParams(p, next), { replace: true });
  };
  const [showCancelled, setShowCancelled] = useState(false);
  const range = useMemo(() => dayRange(date, tz), [date, tz]);
  const bookings = useBookings(bid, range, showCancelled);
  const [creating, setCreating] = useState<CreateBookingInitial | null>(null);
  const [selection, setSelected] = useState<BookingDto | null>(null);

  // The open drawer shows the freshest known version (refetches may bring changes from webhooks / other admins).
  const selected = useMemo(() => {
    const fresh = selection && bookings.data?.find((b) => b.id === selection.id);
    return fresh && selection && fresh.version > selection.version ? fresh : selection;
  }, [selection, bookings.data]);

  const allHalls = useMemo(() => halls.data ?? [], [halls.data]);
  const hallsWithBookings = useMemo(
    () => new Set((bookings.data ?? []).map((b) => b.hall_id)),
    [bookings.data],
  );
  const visibleHalls = useMemo(
    () => visibleHallsFor(allHalls, filter, hallsWithBookings),
    [allHalls, hallsWithBookings, filter],
  );
  // Every hall that can appear as a column (inactive ones too while they still have bookings that day).
  const hallChoices = visibleHallsFor(allHalls, { ...filter, hallIds: [] }, hallsWithBookings).map((h) => ({
    value: h.id,
    label: h.is_active ? h.name : `${h.name} (неактивен)`,
  }));
  const filterableHalls = allHalls.filter((h) => h.is_active || hallsWithBookings.has(h.id));
  const activeHalls = allHalls.filter((h) => h.is_active);
  const isToday = date === todayIn(tz);
  const dayBookings = (bookings.data ?? []).filter((b) => b.status !== 'cancelled');

  if (allHalls.length === 0) {
    return (
      <EmptyState
        icon={<IconBuildingWarehouse size={26} />}
        title="Добавьте первый зал"
        description="Календарь появится, когда в бизнесе будет хотя бы один зал с часами работы"
        action={
          <Button component={Link} to={`/admin/${bid}/halls/new`}>
            Добавить зал
          </Button>
        }
      />
    );
  }

  return (
    <>
      <Group justify="space-between" mb="md" gap="sm">
        <Group gap="xs" data-testid="calendar-date-nav">
          <Tooltip label="Предыдущий день">
            <ActionIcon
              variant="default"
              size="lg"
              onClick={() => setDate(shiftDate(date, -1))}
              aria-label="Предыдущий день"
            >
              <IconChevronLeft size={18} />
            </ActionIcon>
          </Tooltip>
          <DatePickerInput
            aria-label="Дата"
            value={fromDateString(date)}
            onChange={(d) => d && setDate(toDateString(d))}
            valueFormat="dd, D MMMM YYYY"
            w={{ base: 180, sm: 210 }}
          />
          <Tooltip label="Следующий день">
            <ActionIcon
              variant="default"
              size="lg"
              onClick={() => setDate(shiftDate(date, 1))}
              aria-label="Следующий день"
            >
              <IconChevronRight size={18} />
            </ActionIcon>
          </Tooltip>
          <Button variant={isToday ? 'light' : 'default'} onClick={() => setDate(todayIn(tz))}>
            Сегодня
          </Button>
        </Group>
        <Group gap="sm">
          {(locations.data?.length ?? 0) > 1 && (
            <Select
              aria-label="Локация"
              placeholder="Все локации"
              data={(locations.data ?? []).map((l) => ({ value: l.id, label: l.name }))}
              value={filter.locationId}
              onChange={(locationId) => setFilter({ locationId, hallIds: [] })}
              clearable
              w={{ base: '100%', xs: 200 }}
            />
          )}
          {filterableHalls.length > 1 && (
            <MultiSelect
              aria-label="Залы"
              placeholder={filter.hallIds.length ? undefined : 'Все залы'}
              data={hallChoices}
              value={filter.hallIds.filter((id) => hallChoices.some((c) => c.value === id))}
              onChange={(hallIds) => setFilter({ ...filter, hallIds })}
              searchable
              clearable
              hidePickedOptions
              maxDropdownHeight={280}
              w={{ base: '100%', xs: 260 }}
            />
          )}
          <Switch
            label="Показывать отменённые"
            checked={showCancelled}
            onChange={(e) => setShowCancelled(e.currentTarget.checked)}
          />
          <Button
            leftSection={<IconPlus size={16} />}
            onClick={() => setCreating({ hallId: activeHalls[0]?.id ?? null, date, start: null })}
            disabled={activeHalls.length === 0}
          >
            Бронирование
          </Button>
        </Group>
      </Group>

      <Group gap="md" mb="xs">
        <Text size="sm" c="dimmed">
          {dayjs(date).format('dddd, D MMMM')} · бронирований: {dayBookings.length}
          {tz !== dayjs.tz.guess() && ` · время ${tz}`}
        </Text>
        <Group gap={6}>
          <Badge variant="light" color="indigo" size="sm">
            подтверждено
          </Badge>
          <Badge variant="light" color="yellow" size="sm">
            ожидает
          </Badge>
          <Badge variant="light" color="gray" size="sm">
            закрыто / прошло
          </Badge>
        </Group>
        <Text size="xs" c="dimmed">
          Нажмите на свободную ячейку, чтобы создать бронирование
        </Text>
      </Group>

      {bookings.error ? (
        <QueryState isPending={false} error={bookings.error} onRetry={() => void bookings.refetch()}>
          {null}
        </QueryState>
      ) : (
        <div style={{ opacity: bookings.isPending ? 0.5 : 1, transition: 'opacity 120ms' }}>
          <DayGrid
            date={date}
            tz={tz}
            halls={visibleHalls}
            bookings={bookings.data ?? []}
            now={now}
            onCreate={(hallId, start) => setCreating({ hallId, date, start })}
            onOpen={setSelected}
          />
        </div>
      )}

      <CreateBookingModal
        bid={bid}
        tz={tz}
        halls={activeHalls}
        initial={creating}
        onClose={() => setCreating(null)}
      />
      <BookingDrawer
        bid={bid}
        tz={tz}
        halls={allHalls}
        booking={selected}
        onClose={() => setSelected(null)}
        onChanged={setSelected}
      />
    </>
  );
}
