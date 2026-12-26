import { useMemo, useState } from 'react';
import { Alert, Grid, Group, Loader, Paper, Select, Stack, Text, TextInput } from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { minutesToHm, type HallDto, type QuoteBody } from '@hb/shared';
import { errorMessage } from '../../api/client';
import { todayIn } from '../../lib/format';
import { useLiveQuote } from '../api/bookings';
import { fromDateString, toDateString } from '../calendar/dayRange';
import { formatDuration, localMinutesToIso, openRangesAcrossMidnight } from '../calendar/layout';
import { PriceBreakdownView, StaleQuote } from '../components/PriceBreakdownView';

/**
 * «Калькулятор»: prices a hypothetical booking with the server engine (same code path as real bookings).
 * Does not check availability or working hours — it answers "how much would it cost".
 */
export function CalculatorTab({ bid, tz, halls }: { bid: string; tz: string; halls: readonly HallDto[] }) {
  const [hallId, setHallId] = useState<string | null>(halls[0]?.id ?? null);
  const [date, setDate] = useState(() => todayIn(tz));
  const [start, setStart] = useState(18 * 60);
  const [duration, setDuration] = useState(120);
  const [promo, setPromo] = useState('');
  const hall = halls.find((h) => h.id === hallId);
  const step = hall?.slot_step_min ?? 30;

  const startData = useMemo(() => {
    const out: { value: string; label: string }[] = [];
    for (let m = 0; m < 1440; m += step) out.push({ value: String(m), label: minutesToHm(m) });
    return out;
  }, [step]);
  const durationData = useMemo(() => {
    const out: { value: string; label: string }[] = [];
    const first = Math.ceil((hall?.min_duration_min ?? step) / step) * step;
    for (let d = first; d <= 12 * 60; d += step) out.push({ value: String(d), label: formatDuration(d) });
    return out;
  }, [hall, step]);

  const body: QuoteBody | null = hallId
    ? {
        hall_id: hallId,
        starts_at: localMinutesToIso(date, start, tz),
        ends_at: localMinutesToIso(date, start + duration, tz),
        ...(promo.trim() ? { promo_code: promo.trim() } : {}),
      }
    : null;
  const { quote, stale } = useLiveQuote(bid, body, 250);
  const open = hall ? openRangesAcrossMidnight(hall, date) : [];
  const outside = hall && !open.some((o) => o.start <= start && start + duration <= o.end);

  return (
    <Grid gutter="lg">
      <Grid.Col span={{ base: 12, md: 5 }}>
        <Paper withBorder p="md">
          <Stack>
            <Select
              label="Зал"
              data={halls.map((h) => ({ value: h.id, label: h.name }))}
              value={hallId}
              onChange={setHallId}
              allowDeselect={false}
            />
            <DatePickerInput
              label="Дата"
              value={fromDateString(date)}
              onChange={(d) => d && setDate(toDateString(d))}
              valueFormat="dd, D MMMM YYYY"
            />
            <Group grow>
              <Select
                label="Начало"
                data={startData}
                value={String(start)}
                onChange={(v) => v && setStart(Number(v))}
                searchable
                allowDeselect={false}
              />
              <Select
                label="Длительность"
                data={durationData}
                value={String(duration)}
                onChange={(v) => v && setDuration(Number(v))}
                allowDeselect={false}
              />
            </Group>
            <TextInput
              label="Промокод"
              placeholder="Необязательно"
              value={promo}
              onChange={(e) => setPromo(e.currentTarget.value.toUpperCase())}
              error={(!stale && quote.data?.promo_error) || undefined}
            />
          </Stack>
        </Paper>
      </Grid.Col>
      <Grid.Col span={{ base: 12, md: 7 }}>
        <Paper withBorder p="md" bg="gray.0">
          <Stack gap="sm">
            <Group justify="space-between">
              <Text fw={600}>
                Расчёт: {minutesToHm(start)}–{minutesToHm((start + duration) % 1440)},{' '}
                {formatDuration(duration)}
              </Text>
              {stale && <Loader size="xs" aria-label="Пересчитываем" data-testid="quote-loading" />}
            </Group>
            {outside && (
              <Alert color="yellow" p="xs">
                Внимание: это время вне часов работы зала — забронировать его будет нельзя.
              </Alert>
            )}
            {quote.error && !stale ? (
              <Text c="red" size="sm">
                {errorMessage(quote.error)}
              </Text>
            ) : quote.data ? (
              <StaleQuote stale={stale}>
                <PriceBreakdownView breakdown={quote.data.breakdown} tz={tz} />
              </StaleQuote>
            ) : (
              <Text c="dimmed" size="sm">
                {hallId ? 'Считаем…' : 'Добавьте зал, чтобы посчитать стоимость'}
              </Text>
            )}
          </Stack>
        </Paper>
      </Grid.Col>
    </Grid>
  );
}
