import { z } from 'zod';
import { LocalDate, Money, Uuid } from './common';

// GET /api/v1/businesses/:bid/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD (inclusive local dates, max 366 days)
// revenue = Σ total_price of non-cancelled bookings starting in the period;
// utilization = booked_minutes / open_minutes (0..1; 0 when open_minutes = 0).
export const AnalyticsQuery = z.object({ from: LocalDate, to: LocalDate });
export type AnalyticsQuery = z.input<typeof AnalyticsQuery>;
export const AnalyticsMetrics = z.object({
  revenue: Money,
  paid_revenue: Money,
  bookings_count: z.number().int(),
  cancelled_count: z.number().int(),
  booked_minutes: z.number().int(),
  open_minutes: z.number().int(),
  utilization: z.number().min(0).max(1),
  /**
   * Cancelled bookings that are still marked paid: collected money that has to be returned (not part of revenue /
   * paid_revenue until the refund is recorded). Always present in responses.
   */
  refund_due: Money.optional(),
  refund_due_count: z.number().int().optional(),
});
export type AnalyticsMetrics = z.infer<typeof AnalyticsMetrics>;
export const AnalyticsResponse = z.object({
  from: LocalDate,
  to: LocalDate,
  timezone: z.string(),
  totals: AnalyticsMetrics,
  by_hall: z.array(AnalyticsMetrics.extend({ hall_id: Uuid, hall_name: z.string() })),
  by_day: z.array(AnalyticsMetrics.extend({ date: LocalDate })),
});
export type AnalyticsResponse = z.infer<typeof AnalyticsResponse>;
