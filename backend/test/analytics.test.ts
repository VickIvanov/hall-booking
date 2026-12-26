import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { createBusiness, createHall, createTestContext, createUser, type TestContext } from './helpers';
import {
  computeAnalytics,
  localDays,
  openMinutesOn,
  type AnalyticsBooking,
  type AnalyticsHall,
} from '../src/modules/businesses/analytics';

const everyDay = (opens: string, closes: string) =>
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: opens, closes_at: closes }));

const bk = (
  hall_id: string,
  starts: string,
  ends: string,
  extra: Partial<AnalyticsBooking> = {},
): AnalyticsBooking => ({
  hall_id,
  starts_at: new Date(starts),
  ends_at: new Date(ends),
  status: 'confirmed',
  payment_status: 'unpaid',
  total_price: 100_000,
  ...extra,
});

describe('analytics (pure)', () => {
  it('localDays: inclusive range, validation', () => {
    const { dates, bounds } = localDays('2030-01-30', '2030-02-01', 'Europe/Moscow');
    expect(dates).toEqual(['2030-01-30', '2030-01-31', '2030-02-01']);
    expect(new Date(bounds[0]!).toISOString()).toBe('2030-01-29T21:00:00.000Z');
    expect(bounds).toHaveLength(4);
    expect(() => localDays('2030-02-02', '2030-02-01', 'Europe/Moscow')).toThrow(/раньше/);
    expect(() => localDays('2030-01-01', '2031-01-02', 'Europe/Moscow')).toThrow(/366/);
    expect(localDays('2032-01-01', '2032-12-31', 'Europe/Moscow').dates).toHaveLength(366); // leap year OK
  });

  it('openMinutesOn: weekday intervals, 24:00, DST days', () => {
    const hours = [
      { weekday: 1, opens_at: '09:00', closes_at: '12:00' },
      { weekday: 1, opens_at: '13:00', closes_at: '24:00' },
      { weekday: 7, opens_at: '00:00', closes_at: '24:00' },
    ];
    expect(openMinutesOn('2030-01-07', 'Europe/Moscow', hours)).toBe(180 + 660); // Monday
    expect(openMinutesOn('2030-01-08', 'Europe/Moscow', hours)).toBe(0); // Tuesday closed
    // Berlin: 2030-03-31 is a Sunday with the spring-forward gap (23 hours)
    expect(openMinutesOn('2030-03-31', 'Europe/Berlin', hours)).toBe(23 * 60);
    expect(openMinutesOn('2030-10-27', 'Europe/Berlin', hours)).toBe(25 * 60);
  });

  it('aggregates revenue, paid revenue, counts, minutes and utilization by hall and day', () => {
    const halls: AnalyticsHall[] = [
      { id: 'h1', name: 'Один', working_hours: everyDay('10:00', '20:00') }, // 600 min/day
      { id: 'h2', name: 'Два', working_hours: [] }, // always closed
    ];
    // Moscow = UTC+3. Period: 2030-01-07 (Mon) .. 2030-01-08 (Tue)
    const bookings = [
      bk('h1', '2030-01-07T07:00:00Z', '2030-01-07T09:00:00Z', {
        total_price: 200_000,
        payment_status: 'paid',
      }), // 10-12
      bk('h1', '2030-01-07T10:00:00Z', '2030-01-07T11:00:00Z', { status: 'cancelled', total_price: 50_000 }),
      bk('h1', '2030-01-08T08:00:00Z', '2030-01-08T09:30:00Z', { total_price: 150_000, status: 'pending' }),
      bk('h1', '2030-01-09T08:00:00Z', '2030-01-09T09:00:00Z'), // after period (Jan 9 local) → ignored
      bk('h1', '2030-01-06T20:00:00Z', '2030-01-06T20:59:00Z'), // Jan 6 23:00 local → before period
    ];
    const r = computeAnalytics({
      from: '2030-01-07',
      to: '2030-01-08',
      timezone: 'Europe/Moscow',
      halls,
      bookings,
    });
    expect(r.totals).toEqual({
      revenue: 350_000,
      paid_revenue: 200_000,
      bookings_count: 2,
      cancelled_count: 1,
      booked_minutes: 210,
      open_minutes: 1200,
      utilization: 0.175,
    });
    expect(r.by_hall).toEqual([
      expect.objectContaining({ hall_id: 'h1', hall_name: 'Один', revenue: 350_000, open_minutes: 1200 }),
      expect.objectContaining({
        hall_id: 'h2',
        hall_name: 'Два',
        revenue: 0,
        open_minutes: 0,
        utilization: 0,
      }),
    ]);
    expect(r.by_day).toEqual([
      expect.objectContaining({
        date: '2030-01-07',
        revenue: 200_000,
        booked_minutes: 120,
        cancelled_count: 1,
        utilization: 0.2,
      }),
      expect.objectContaining({
        date: '2030-01-08',
        revenue: 150_000,
        booked_minutes: 90,
        utilization: 0.15,
      }),
    ]);
  });

  it('splits a booking across local midnight; revenue goes to the start day; caps utilization at 1', () => {
    const halls: AnalyticsHall[] = [{ id: 'h', name: 'H', working_hours: everyDay('22:00', '24:00') }];
    // Moscow 2030-01-07 22:00 → 2030-01-08 02:00 (crosses midnight; the 00–02 part is outside working hours)
    const bookings = [bk('h', '2030-01-07T19:00:00Z', '2030-01-07T23:00:00Z')];
    const r = computeAnalytics({
      from: '2030-01-07',
      to: '2030-01-08',
      timezone: 'Europe/Moscow',
      halls,
      bookings,
    });
    expect(r.by_day[0]).toMatchObject({
      revenue: 100_000,
      bookings_count: 1,
      booked_minutes: 120,
      utilization: 1,
    });
    expect(r.by_day[1]).toMatchObject({ revenue: 0, bookings_count: 0, booked_minutes: 120, utilization: 1 });

    // a booking that started before the period contributes minutes but not revenue
    const only2nd = computeAnalytics({
      from: '2030-01-08',
      to: '2030-01-08',
      timezone: 'Europe/Moscow',
      halls,
      bookings,
    });
    expect(only2nd.totals).toMatchObject({ revenue: 0, bookings_count: 0, booked_minutes: 120 });
  });

  it('empty period data → zeros, utilization 0', () => {
    const r = computeAnalytics({
      from: '2030-01-01',
      to: '2030-01-01',
      timezone: 'UTC',
      halls: [],
      bookings: [],
    });
    expect(r.totals).toEqual({
      revenue: 0,
      paid_revenue: 0,
      bookings_count: 0,
      cancelled_count: 0,
      booked_minutes: 0,
      open_minutes: 0,
      utilization: 0,
    });
    expect(r.by_day).toHaveLength(1);
  });
});

describe('GET /businesses/:bid/analytics', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await createTestContext();
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it('computes revenue and utilization in the business timezone', async () => {
    const u = await createUser(ctx.db);
    const { business, location } = await createBusiness(ctx.db, u.user.id, { timezone: 'Asia/Novosibirsk' }); // UTC+7
    const h1 = await createHall(ctx.db, business, location, { name: 'А' }); // 09–23 = 840 min/day
    const h2 = await createHall(ctx.db, business, location, {
      name: 'Б',
      hours: [{ weekday: 1, opens_at: '10:00', closes_at: '12:00' }],
    });
    const inactiveUnused = await createHall(ctx.db, business, location, {
      name: 'Скрытый',
      is_active: false,
    });
    const inactiveUsed = await createHall(ctx.db, business, location, {
      name: 'Архив',
      is_active: false,
      hours: [],
    });
    const ins = (hallId: string, s: string, e: string, extra: Record<string, unknown> = {}) =>
      ctx.db
        .insertInto('bookings')
        .values({
          business_id: business.id,
          hall_id: hallId,
          client_name: 'К',
          client_phone: '+79990000000',
          starts_at: new Date(s),
          ends_at: new Date(e),
          total_price: 100_000,
          source: 'admin',
          price_breakdown: '{}',
          ...extra,
        })
        .execute();
    // 2030-01-07 is Monday. Local 10:00 = 03:00Z.
    await ins(h1.id, '2030-01-07T03:00:00Z', '2030-01-07T05:00:00Z', { payment_status: 'paid' });
    await ins(h2.id, '2030-01-07T03:00:00Z', '2030-01-07T04:00:00Z', { total_price: 70_000 });
    await ins(h1.id, '2030-01-07T06:00:00Z', '2030-01-07T07:00:00Z', {
      status: 'cancelled',
      cancelled_at: new Date(),
      cancelled_by: 'admin',
    });
    await ins(inactiveUsed.id, '2030-01-07T08:00:00Z', '2030-01-07T09:00:00Z', { total_price: 30_000 });
    // a booking at 2030-01-06 18:00Z is 2030-01-07 01:00 local → in period
    await ins(h1.id, '2030-01-06T18:00:00Z', '2030-01-06T18:30:00Z', { total_price: 1 });
    // another business's booking must not leak in
    const { business: other, location: otherLoc } = await createBusiness(ctx.db, u.user.id);
    const oh = await createHall(ctx.db, other, otherLoc);
    await ctx.db
      .insertInto('bookings')
      .values({
        business_id: other.id,
        hall_id: oh.id,
        client_name: 'X',
        client_phone: '+79990000001',
        starts_at: new Date('2030-01-07T05:00:00Z'),
        ends_at: new Date('2030-01-07T06:00:00Z'),
        total_price: 999_999,
        source: 'admin',
        price_breakdown: '{}',
      })
      .execute();

    const res = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.analytics(business.id)}?from=2030-01-07&to=2030-01-07`,
      headers: u.headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ from: '2030-01-07', to: '2030-01-07', timezone: 'Asia/Novosibirsk' });
    expect(body.by_hall.map((h: { hall_id: string }) => h.hall_id)).toEqual([h1.id, inactiveUsed.id, h2.id]);
    expect(body.by_hall.map((h: { hall_id: string }) => h.hall_id)).not.toContain(inactiveUnused.id);
    const byId = Object.fromEntries(body.by_hall.map((h: { hall_id: string }) => [h.hall_id, h]));
    expect(byId[h1.id]).toMatchObject({
      revenue: 100_001,
      paid_revenue: 100_000,
      bookings_count: 2,
      cancelled_count: 1,
      booked_minutes: 150,
      open_minutes: 840,
    });
    expect(byId[h2.id]).toMatchObject({
      revenue: 70_000,
      booked_minutes: 60,
      open_minutes: 120,
      utilization: 0.5,
    });
    expect(byId[inactiveUsed.id]).toMatchObject({ revenue: 30_000, open_minutes: 0, utilization: 0 });
    expect(body.totals).toMatchObject({
      revenue: 200_001,
      paid_revenue: 100_000,
      bookings_count: 4,
      cancelled_count: 1,
      booked_minutes: 270,
      open_minutes: 960,
      utilization: 0.2813,
    });
    expect(body.by_day).toEqual([expect.objectContaining({ date: '2030-01-07', revenue: 200_001 })]);
  });

  it('validates the period', async () => {
    const u = await createUser(ctx.db);
    const { business } = await createBusiness(ctx.db, u.user.id);
    const call = (qs: string) =>
      ctx.app.inject({ method: 'GET', url: `${apiPaths.analytics(business.id)}${qs}`, headers: u.headers });
    expect((await call('')).statusCode).toBe(400);
    expect((await call('?from=2030-01-02&to=2030-01-01')).statusCode).toBe(400);
    expect((await call('?from=2030-01-01&to=2031-06-01')).statusCode).toBe(400);
    expect((await call('?from=2030-13-01&to=2030-12-01')).statusCode).toBe(400);
    const ok = await call('?from=2030-01-01&to=2030-12-31');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().by_day).toHaveLength(365);
  });
});
