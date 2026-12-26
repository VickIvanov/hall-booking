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
      // cancelled while paid → money to return, not revenue
      bk('h1', '2030-01-07T10:00:00Z', '2030-01-07T11:00:00Z', {
        status: 'cancelled',
        total_price: 50_000,
        payment_status: 'paid',
      }),
      bk('h1', '2030-01-08T12:00:00Z', '2030-01-08T13:00:00Z', { status: 'cancelled', total_price: 7_000 }),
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
      cancelled_count: 2,
      refund_due: 50_000,
      refund_due_count: 1,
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
        refund_due: 50_000,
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
      refund_due: 0,
      refund_due_count: 0,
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

  it('SQL aggregation equals the reference implementation (random bookings, DST zone, midnight crossings)', async () => {
    const u = await createUser(ctx.db);
    const { business, location } = await createBusiness(ctx.db, u.user.id, { timezone: 'Europe/Berlin' });
    const halls = [
      await createHall(ctx.db, business, location, { name: 'A' }),
      await createHall(ctx.db, business, location, { name: 'B', hours: [] }),
      await createHall(ctx.db, business, location, { name: 'C', is_active: false }),
    ];
    // Deterministic PRNG; Berlin DST change 2030-03-31 inside the period.
    let seed = 42;
    const rnd = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const statuses = ['confirmed', 'pending', 'cancelled'] as const;
    const payments = ['unpaid', 'paid', 'refunded'] as const;
    const rows: AnalyticsBooking[] = [];
    const base = Date.parse('2030-03-25T00:00:00Z');
    for (let i = 0; i < 200; i += 1) {
      const start = base + Math.floor(rnd() * 14 * 24 * 4) * 15 * 60_000;
      const end = start + (1 + Math.floor(rnd() * 48)) * 15 * 60_000; // up to 12h, often across midnight
      rows.push({
        hall_id: halls[i % halls.length]!.id,
        starts_at: new Date(start),
        ends_at: new Date(end),
        status: statuses[Math.floor(rnd() * 3)]!,
        payment_status: payments[Math.floor(rnd() * 3)]!,
        total_price: Math.floor(rnd() * 500_000),
      });
    }
    // Live bookings of one hall must not overlap (exclusion constraint): clashing ones become cancelled.
    const live: AnalyticsBooking[] = [];
    for (const r of rows) {
      if (r.status === 'cancelled') continue;
      if (live.some((l) => l.hall_id === r.hall_id && l.starts_at < r.ends_at && r.starts_at < l.ends_at)) {
        r.status = 'cancelled';
      } else live.push(r);
    }
    await ctx.db
      .insertInto('bookings')
      .values(
        rows.map((r) => ({
          business_id: business.id,
          hall_id: r.hall_id,
          client_name: 'К',
          client_phone: '+79990000000',
          starts_at: r.starts_at,
          ends_at: r.ends_at,
          status: r.status,
          payment_status: r.payment_status,
          total_price: r.total_price,
          source: 'admin' as const,
          price_breakdown: '{}',
          ...(r.status === 'cancelled' && { cancelled_at: new Date(), cancelled_by: 'admin' as const }),
        })),
      )
      .execute();
    const hours = await ctx.db.selectFrom('hall_working_hours').selectAll().execute();
    for (const [from, to] of [
      ['2030-03-25', '2030-04-07'],
      ['2030-03-31', '2030-03-31'],
      ['2030-03-28', '2030-04-02'],
    ] as const) {
      const res = await ctx.app.inject({
        method: 'GET',
        url: `${apiPaths.analytics(business.id)}?from=${from}&to=${to}`,
        headers: u.headers,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const shown = new Set(body.by_hall.map((h: { hall_id: string }) => h.hall_id));
      const expected = computeAnalytics({
        from,
        to,
        timezone: 'Europe/Berlin',
        halls: halls
          .filter((h) => shown.has(h.id))
          .map((h) => ({
            id: h.id,
            name: h.name,
            working_hours: hours
              .filter((w) => w.hall_id === h.id)
              .map((w) => ({
                weekday: w.weekday,
                opens_at: w.opens_at.slice(0, 5),
                closes_at: w.closes_at.slice(0, 5),
              })),
          })),
        bookings: rows,
      });
      expect(body.totals, `${from}..${to}`).toEqual(expected.totals);
      expect(body.by_day).toEqual(expected.by_day);
      expect(body.by_hall).toEqual(expected.by_hall);
    }
  });

  it('a paid booking cancelled by the client is flagged for refund and reported, not silently dropped', async () => {
    const owner = await createUser(ctx.db);
    const client = await createUser(ctx.db, { name: 'Клиент' });
    const { business, location } = await createBusiness(ctx.db, owner.user.id);
    const hall = await createHall(ctx.db, business, location);
    const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    const created = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(business.slug),
      headers: client.headers,
      payload: {
        hall_id: hall.id,
        starts_at: new Date(`${day}T17:00:00+03:00`).toISOString(),
        ends_at: new Date(`${day}T18:00:00+03:00`).toISOString(),
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const paid = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.bookingPaymentStatus(business.id, id),
      headers: owner.headers,
      payload: { payment_status: 'paid' },
    });
    expect(paid.statusCode, paid.body).toBe(200);
    expect(paid.json().refund_due).toBe(false);
    const cancel = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(id),
      headers: client.headers,
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(cancel.json()).toMatchObject({ status: 'cancelled', payment_status: 'paid', refund_due: true });

    const analytics = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.analytics(business.id)}?from=${day}&to=${day}`,
      headers: owner.headers,
    });
    expect(analytics.json().totals).toMatchObject({
      paid_revenue: 0,
      cancelled_count: 1,
      refund_due: created.json().total_price,
      refund_due_count: 1,
    });
    const from = encodeURIComponent(new Date(`${day}T00:00:00+03:00`).toISOString());
    const to = encodeURIComponent(new Date(`${day}T23:59:00+03:00`).toISOString());
    const list = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.bookings(business.id)}?from=${from}&to=${to}&refund_due=true`,
      headers: owner.headers,
    });
    expect(list.json().items.map((b: { id: string; refund_due: boolean }) => [b.id, b.refund_due])).toEqual([
      [id, true],
    ]);

    // Recording the refund clears the flag and the metric.
    const refunded = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.bookingPaymentStatus(business.id, id),
      headers: owner.headers,
      payload: { payment_status: 'refunded' },
    });
    expect(refunded.json().refund_due).toBe(false);
    const after = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.analytics(business.id)}?from=${day}&to=${day}`,
      headers: owner.headers,
    });
    expect(after.json().totals).toMatchObject({ refund_due: 0, refund_due_count: 0 });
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
