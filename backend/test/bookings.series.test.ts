import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiPaths, type BookingDto, type CreateSeriesResponse } from '@hb/shared';
import { createTestContext, type TestContext } from './helpers';
import { adminCreate, bookingBody, DAY, msk, NOW, setupBusiness } from './bookings-fixtures';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});
beforeEach(() => {
  ctx.clock.current = NOW;
});

const seriesBody = (hallId: string, extra: object = {}) => ({
  hall_id: hallId,
  first_starts_at: msk(DAY, '19:00'),
  duration_min: 90,
  count: 4,
  client_name: 'Танцевальная группа',
  client_phone: '+79990002233',
  ...extra,
});

describe('regular bookings (series)', () => {
  it('creates weekly bookings at the same local time and reports conflicts', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    // occupy the 3rd week
    await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, '2030-01-22', '20:00', '21:00'));
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.series(business.id),
      headers: owner.headers,
      payload: seriesBody(hall.id),
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<CreateSeriesResponse>();
    expect(body.series_id).toBeTruthy();
    expect(body.created.map((b) => b.starts_at)).toEqual([
      msk('2030-01-08', '19:00'),
      msk('2030-01-15', '19:00'),
      msk('2030-01-29', '19:00'),
    ]);
    expect(body.created.every((b) => b.series_id === body.series_id && b.total_price === 150000)).toBe(true);
    expect(body.conflicts).toEqual([
      {
        starts_at: msk('2030-01-22', '19:00'),
        ends_at: msk('2030-01-22', '20:30'),
        code: 'SLOT_TAKEN',
        message: expect.any(String),
      },
    ]);
    const events = await ctx.db
      .selectFrom('outbox_events')
      .select('type')
      .where('business_id', '=', business.id)
      .where('type', '=', 'booking.created')
      .execute();
    expect(events).toHaveLength(4); // 1 manual + 3 from the series

    const got = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.seriesItem(business.id, body.series_id!),
      headers: owner.headers,
    });
    expect(got.statusCode).toBe(200);
    expect(got.json()).toMatchObject({
      id: body.series_id,
      hall_id: hall.id,
      rule: { first_starts_at: msk(DAY, '19:00'), duration_min: 90, count: 4, interval_weeks: 1 },
    });
    expect(got.json().bookings).toHaveLength(3);
  });

  it('all_or_nothing: any conflict → 409 with the report and nothing is written', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, '2030-01-15', '19:00', '20:00'));
    const before = await ctx.db
      .selectFrom('outbox_events')
      .select('id')
      .where('business_id', '=', business.id)
      .execute();
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.series(business.id),
      headers: owner.headers,
      payload: seriesBody(hall.id, { all_or_nothing: true }),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toMatchObject({
      series_id: null,
      created: [],
      conflicts: [{ starts_at: msk('2030-01-15', '19:00'), code: 'SLOT_TAKEN' }],
    });
    const bookings = await ctx.db
      .selectFrom('bookings')
      .select('id')
      .where('business_id', '=', business.id)
      .execute();
    expect(bookings).toHaveLength(1);
    const series = await ctx.db
      .selectFrom('booking_series')
      .select('id')
      .where('business_id', '=', business.id)
      .execute();
    expect(series).toHaveLength(0);
    const after = await ctx.db
      .selectFrom('outbox_events')
      .select('id')
      .where('business_id', '=', business.id)
      .execute();
    expect(after).toHaveLength(before.length);
  });

  it('keeps local wall-clock time across a DST change (Europe/Berlin), every 2 weeks', async () => {
    const { owner, business, hall } = await setupBusiness(ctx, { timezone: 'Europe/Berlin' });
    ctx.clock.current = new Date('2030-03-01T00:00:00Z');
    // DST in Berlin starts 2030-03-31. 2030-03-19 (Tue) 10:00 CET = 09:00Z; 2030-04-02 10:00 CEST = 08:00Z.
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.series(business.id),
      headers: owner.headers,
      payload: seriesBody(hall.id, {
        first_starts_at: '2030-03-19T09:00:00Z',
        duration_min: 60,
        count: 2,
        interval_weeks: 2,
      }),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().created.map((b: BookingDto) => b.starts_at)).toEqual([
      '2030-03-19T09:00:00.000Z',
      '2030-04-02T08:00:00.000Z',
    ]);
  });

  it('per-occurrence rule violations become conflicts; shared ones fail the request', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    ctx.clock.current = new Date(msk('2030-01-09', '00:00'));
    // the first occurrence (2030-01-08) is in the past
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.series(business.id),
      headers: owner.headers,
      payload: seriesBody(hall.id, { count: 2 }),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().created).toHaveLength(1);
    expect(res.json().conflicts.map((c: { code: string }) => c.code)).toEqual(['IN_PAST']);

    const bad = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.series(business.id),
      headers: owner.headers,
      payload: seriesBody(hall.id, { duration_min: 45 }),
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.code).toBe('INVALID_DURATION');

    const outside = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.series(business.id),
      headers: owner.headers,
      payload: seriesBody(hall.id, { first_starts_at: msk('2030-01-15', '22:30') }),
    });
    expect(outside.statusCode).toBe(201);
    expect(outside.json()).toMatchObject({ series_id: null, created: [] });
    expect(outside.json().conflicts.every((c: { code: string }) => c.code === 'OUTSIDE_WORKING_HOURS')).toBe(
      true,
    );
  });

  it('cancelling a series cancels only its future live bookings', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const created = (
      await ctx.app.inject({
        method: 'POST',
        url: apiPaths.series(business.id),
        headers: owner.headers,
        payload: seriesBody(hall.id, { count: 3 }),
      })
    ).json<CreateSeriesResponse>();
    ctx.clock.current = new Date(msk('2030-01-10', '00:00')); // first one is past
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.seriesCancel(business.id, created.series_id!),
      headers: owner.headers,
      payload: { reason: 'Группа закрылась' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().cancelled.map((b: BookingDto) => b.starts_at)).toEqual([
      msk('2030-01-15', '19:00'),
      msk('2030-01-22', '19:00'),
    ]);
    const rows = await ctx.db
      .selectFrom('bookings')
      .select(['status'])
      .where('series_id', '=', created.series_id)
      .orderBy('starts_at')
      .execute();
    expect(rows.map((r) => r.status)).toEqual(['confirmed', 'cancelled', 'cancelled']);

    const other = await setupBusiness(ctx);
    const foreign = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.seriesItem(other.business.id, created.series_id!),
      headers: other.owner.headers,
    });
    expect(foreign.statusCode).toBe(404);
  });
});
