import type { ReactNode } from 'react';
import { Divider, Group, Stack, Text } from '@mantine/core';
import type { PriceBreakdown } from '@hb/shared';
import { formatRub, formatTime } from '../../lib/format';
import { formatDuration } from '../calendar/layout';

/** Price breakdown: per-tariff segments, subtotal, duration discount, promo, total. */
export function PriceBreakdownView({ breakdown, tz }: { breakdown: PriceBreakdown; tz: string }) {
  return (
    <Stack gap={6}>
      {breakdown.lines.map((l, i) => (
        <Group key={i} justify="space-between" align="flex-start" wrap="nowrap" gap="sm">
          <div style={{ minWidth: 0 }}>
            <Text size="sm" style={{ whiteSpace: 'nowrap' }}>
              {formatTime(l.starts_at, tz)}–{formatTime(l.ends_at, tz)}
            </Text>
            <Text size="xs" c="dimmed">
              {l.rule_name ?? (l.rule_id ? 'Тариф' : 'Базовая цена')} · {formatDuration(l.minutes)} ×{' '}
              {formatRub(l.price_per_hour)}/ч
            </Text>
          </div>
          <Text size="sm" style={{ whiteSpace: 'nowrap' }}>
            {formatRub(l.amount)}
          </Text>
        </Group>
      ))}
      {(breakdown.duration_discount || breakdown.promo) && (
        <Group justify="space-between">
          <Text size="sm" c="dimmed">
            Сумма по тарифам
          </Text>
          <Text size="sm">{formatRub(breakdown.subtotal)}</Text>
        </Group>
      )}
      {breakdown.duration_discount && (
        <Group justify="space-between" wrap="nowrap">
          <Text size="sm" c="teal">
            Скидка от {formatDuration(breakdown.duration_discount.min_duration_min)} (
            {breakdown.duration_discount.percent}%)
          </Text>
          <Text size="sm" c="teal">
            −{formatRub(breakdown.duration_discount.amount)}
          </Text>
        </Group>
      )}
      {breakdown.promo && (
        <Group justify="space-between" wrap="nowrap">
          <Text size="sm" c="teal">
            Промокод {breakdown.promo.code}
            {breakdown.promo.percent ? ` (${breakdown.promo.percent}%)` : ''}
          </Text>
          <Text size="sm" c="teal">
            −{formatRub(breakdown.promo.amount)}
          </Text>
        </Group>
      )}
      <Divider />
      <Group justify="space-between">
        <Text fw={600}>Итого</Text>
        <Text fw={700} size="lg" data-testid="price-total">
          {formatRub(breakdown.total)}
        </Text>
      </Group>
    </Stack>
  );
}

/** Dims a quote that no longer matches the inputs (a new one is being calculated) and marks it busy for a11y. */
export function StaleQuote({ stale, children }: { stale: boolean; children: ReactNode }) {
  return (
    <div
      aria-busy={stale}
      data-testid="quote-result"
      data-stale={stale || undefined}
      style={{
        opacity: stale ? 0.4 : 1,
        transition: 'opacity 120ms',
        pointerEvents: stale ? 'none' : undefined,
      }}
    >
      {children}
    </div>
  );
}
