import { useMemo, useState } from 'react';
import {
  Box,
  Button,
  Group,
  Paper,
  Progress,
  SimpleGrid,
  Stack,
  Table,
  Text,
  Title,
  Tooltip,
} from '@mantine/core';
import { DatePickerInput, type DatesRangeValue } from '@mantine/dates';
import type { AnalyticsMetrics } from '@hb/shared';
import { formatRub, todayIn } from '../lib/format';
import { dayjs } from '../lib/dayjs';
import { useAnalytics } from './api/analytics';
import { useBusiness } from './api/business';
import { fromDateString, toDateString } from './calendar/dayRange';
import { formatDuration } from './calendar/layout';
import { PageHeader } from './components/PageHeader';
import { EmptyState, QueryState } from './components/QueryState';
import { periodPresets } from './analytics/periods';
import { useBid } from './useBid';

const pct = (u: number) => `${Math.round(u * 100)}%`;

export function AnalyticsPage() {
  const bid = useBid();
  const business = useBusiness(bid);
  return (
    <>
      <PageHeader title="Аналитика" description="Выручка и загрузка залов за период" />
      <QueryState isPending={business.isPending} error={business.error}>
        {business.data && <AnalyticsView bid={bid} tz={business.data.timezone} />}
      </QueryState>
    </>
  );
}

function AnalyticsView({ bid, tz }: { bid: string; tz: string }) {
  const today = todayIn(tz);
  const presets = useMemo(() => periodPresets(today), [today]);
  const [range, setRange] = useState<{ from: string; to: string }>(presets[1]!.range);
  const [picker, setPicker] = useState<DatesRangeValue>([
    fromDateString(range.from),
    fromDateString(range.to),
  ]);
  const q = useAnalytics(bid, range.from, range.to);

  const applyPicker = (v: DatesRangeValue) => {
    setPicker(v);
    if (v[0] && v[1]) setRange({ from: toDateString(v[0]), to: toDateString(v[1]) });
  };
  const choose = (r: { from: string; to: string }) => {
    setRange(r);
    setPicker([fromDateString(r.from), fromDateString(r.to)]);
  };

  return (
    <Stack>
      <Group gap="xs">
        <DatePickerInput
          type="range"
          aria-label="Период"
          value={picker}
          onChange={applyPicker}
          valueFormat="D MMM YYYY"
          w={260}
        />
        {presets.map((p) => (
          <Button
            key={p.label}
            size="xs"
            variant={p.range.from === range.from && p.range.to === range.to ? 'light' : 'default'}
            onClick={() => choose(p.range)}
          >
            {p.label}
          </Button>
        ))}
      </Group>

      <QueryState isPending={q.isPending} error={q.error} onRetry={() => void q.refetch()}>
        {q.data && (
          <Stack style={{ opacity: q.isPlaceholderData ? 0.6 : 1 }}>
            <Kpis totals={q.data.totals} />
            {q.data.totals.bookings_count === 0 && q.data.totals.cancelled_count === 0 ? (
              <EmptyState title="За этот период бронирований нет" description="Выберите другой период." />
            ) : (
              <>
                <Paper withBorder p="md">
                  <Title order={5} mb={4}>
                    Выручка по дням
                  </Title>
                  <Text size="xs" c="dimmed" mb="sm">
                    Без отменённых бронирований, по дате начала
                  </Text>
                  <DayBars
                    items={q.data.by_day.map((d) => ({ key: d.date, value: d.revenue, m: d }))}
                    format={formatRub}
                    label={(k) => dayjs(k).format('D MMM')}
                  />
                </Paper>
                <Paper withBorder p="md">
                  <Title order={5} mb={4}>
                    Загрузка по дням
                  </Title>
                  <Text size="xs" c="dimmed" mb="sm">
                    Доля забронированного времени от рабочих часов всех залов
                  </Text>
                  <DayBars
                    items={q.data.by_day.map((d) => ({ key: d.date, value: d.utilization, m: d }))}
                    format={pct}
                    label={(k) => dayjs(k).format('D MMM')}
                    max={1}
                  />
                </Paper>
              </>
            )}
            <Paper withBorder p="md">
              <Title order={5} mb="sm">
                По залам
              </Title>
              <Table.ScrollContainer minWidth={640}>
                <Table verticalSpacing="xs" fz="sm" striped>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Зал</Table.Th>
                      <Table.Th ta="right">Выручка</Table.Th>
                      <Table.Th ta="right">Оплачено</Table.Th>
                      <Table.Th ta="right">Брони</Table.Th>
                      <Table.Th ta="right">Отмены</Table.Th>
                      <Table.Th w={220}>Загрузка</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {[...q.data.by_hall]
                      .sort((a, b) => b.revenue - a.revenue)
                      .map((h) => (
                        <Table.Tr key={h.hall_id}>
                          <Table.Td>{h.hall_name}</Table.Td>
                          <Table.Td ta="right" fw={600}>
                            {formatRub(h.revenue)}
                          </Table.Td>
                          <Table.Td ta="right">{formatRub(h.paid_revenue)}</Table.Td>
                          <Table.Td ta="right">{h.bookings_count}</Table.Td>
                          <Table.Td ta="right">{h.cancelled_count}</Table.Td>
                          <Table.Td>
                            <Group gap="xs" wrap="nowrap">
                              <Progress
                                value={h.utilization * 100}
                                color="indigo"
                                style={{ flex: 1 }}
                                aria-label={`Загрузка ${h.hall_name}`}
                              />
                              <Text size="xs" w={36} ta="right">
                                {pct(h.utilization)}
                              </Text>
                            </Group>
                            <Text size="xs" c="dimmed">
                              {formatDuration(h.booked_minutes)} из {formatDuration(h.open_minutes)}
                            </Text>
                          </Table.Td>
                        </Table.Tr>
                      ))}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            </Paper>
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

function Kpis({ totals }: { totals: AnalyticsMetrics }) {
  const items = [
    {
      label: 'Выручка',
      value: formatRub(totals.revenue),
      hint: `оплачено ${formatRub(totals.paid_revenue)}`,
    },
    {
      label: 'Бронирований',
      value: String(totals.bookings_count),
      hint: `отменено ${totals.cancelled_count}`,
    },
    {
      label: 'Загрузка залов',
      value: pct(totals.utilization),
      hint: `${formatDuration(totals.booked_minutes)} из ${formatDuration(totals.open_minutes)}`,
    },
    {
      label: 'Средний чек',
      value: totals.bookings_count ? formatRub(Math.round(totals.revenue / totals.bookings_count)) : '—',
      hint: 'на одно бронирование',
    },
  ];
  return (
    <SimpleGrid cols={{ base: 2, md: 4 }}>
      {items.map((i) => (
        <Paper key={i.label} withBorder p="md">
          <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
            {i.label}
          </Text>
          <Text size="xl" fw={700} data-testid={`kpi-${i.label}`}>
            {i.value}
          </Text>
          <Text size="xs" c="dimmed">
            {i.hint}
          </Text>
        </Paper>
      ))}
    </SimpleGrid>
  );
}

/** Value labels above every bar fit up to this many days; longer periods label only the maximum. */
const LABEL_ALL_UP_TO = 14;

/**
 * Single-series vertical bars with a scale (max at the top, 0 at the baseline) and value labels. Details of a day
 * are shown in a tooltip on hover/focus/touch and, for phones, in a line under the chart after a tap.
 */
function DayBars({
  items,
  format,
  label,
  max,
}: {
  items: { key: string; value: number; m: AnalyticsMetrics }[];
  format: (v: number) => string;
  label: (key: string) => string;
  max?: number;
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const top = max ?? Math.max(1, ...items.map((i) => i.value));
  const peak = Math.max(...items.map((i) => i.value));
  const every = Math.max(1, Math.ceil(items.length / 10));
  const labelAll = items.length <= LABEL_ALL_UP_TO;
  const H = 140;
  const LABEL_H = 16;
  const barArea = H - LABEL_H;
  const dayTitle = (key: string) => dayjs(key).format('dd, D MMMM');
  const selected = items.find((i) => i.key === selectedKey) ?? null;
  return (
    <Box>
      <Group gap="xs" wrap="nowrap" align="stretch">
        <Stack
          justify="space-between"
          gap={0}
          h={H}
          pt={LABEL_H - 6}
          data-testid="day-bars-axis"
          style={{ flexShrink: 0 }}
        >
          <Text size="10px" c="dimmed" ta="right">
            {format(top)}
          </Text>
          <Text size="10px" c="dimmed" ta="right">
            {format(0)}
          </Text>
        </Stack>
        <Box style={{ overflowX: 'auto', flex: 1 }}>
          <Group
            gap={2}
            align="flex-end"
            wrap="nowrap"
            h={H}
            style={{
              borderBottom: '1px solid var(--mantine-color-gray-3)',
              // Top gridline at the scale maximum.
              backgroundImage: `linear-gradient(var(--mantine-color-gray-2), var(--mantine-color-gray-2))`,
              backgroundSize: `100% 1px`,
              backgroundPosition: `0 ${LABEL_H}px`,
              backgroundRepeat: 'no-repeat',
              minWidth: items.length * (labelAll ? 28 : 10),
            }}
          >
            {items.map((i) => {
              const showValue = i.value > 0 && (labelAll || i.value === peak);
              const details = `${dayTitle(i.key)}: ${format(i.value)}, бронирований: ${i.m.bookings_count}`;
              return (
                <Tooltip
                  key={i.key}
                  events={{ hover: true, focus: true, touch: true }}
                  label={
                    <Stack gap={0}>
                      <Text size="xs" fw={600}>
                        {dayTitle(i.key)}
                      </Text>
                      <Text size="xs">{format(i.value)}</Text>
                      <Text size="xs">бронирований: {i.m.bookings_count}</Text>
                    </Stack>
                  }
                >
                  <Box
                    role="button"
                    tabIndex={0}
                    aria-label={details}
                    aria-pressed={selectedKey === i.key}
                    onClick={() => setSelectedKey((k) => (k === i.key ? null : i.key))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedKey((k) => (k === i.key ? null : i.key));
                      }
                    }}
                    style={{
                      flex: 1,
                      height: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'flex-end',
                      alignItems: 'center',
                      cursor: 'pointer',
                      outlineOffset: 1,
                      background: selectedKey === i.key ? 'var(--mantine-color-indigo-0)' : undefined,
                    }}
                    data-testid="day-bar"
                  >
                    {showValue && (
                      <Text
                        size="9px"
                        c="dimmed"
                        lh={`${LABEL_H}px`}
                        style={{ whiteSpace: 'nowrap' }}
                        data-testid="day-bar-value"
                      >
                        {format(i.value)}
                      </Text>
                    )}
                    <Box
                      w="100%"
                      style={{
                        height: `${Math.max(i.value > 0 ? 2 : 0, Math.min(1, i.value / top) * (barArea - 2))}px`,
                        background: 'var(--mantine-color-indigo-5)',
                        borderRadius: '4px 4px 0 0',
                      }}
                    />
                  </Box>
                </Tooltip>
              );
            })}
          </Group>
          <Group gap={2} wrap="nowrap" style={{ minWidth: items.length * (labelAll ? 28 : 10) }}>
            {items.map((i, idx) => (
              <Text key={i.key} size="10px" c="dimmed" ta="center" style={{ flex: 1, whiteSpace: 'nowrap' }}>
                {idx % every === 0 ? label(i.key) : ''}
              </Text>
            ))}
          </Group>
        </Box>
      </Group>
      <Text
        size="xs"
        mt={4}
        c={selected ? undefined : 'dimmed'}
        data-testid="day-bar-details"
        aria-live="polite"
      >
        {selected
          ? `${dayTitle(selected.key)}: ${format(selected.value)} · бронирований: ${selected.m.bookings_count}`
          : 'Нажмите на столбец, чтобы увидеть значение за день'}
      </Text>
    </Box>
  );
}
