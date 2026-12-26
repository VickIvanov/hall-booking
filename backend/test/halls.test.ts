import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths, type WorkingHoursInterval } from '@hb/shared';
import {
  createBusiness,
  createHall,
  createTestContext,
  createUser,
  type TestContext,
  type TestUser,
} from './helpers';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});

type Headers = { authorization: string };
const req = (
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  headers: Headers,
  payload?: unknown,
) => ctx.app.inject({ method, url, headers, ...(payload !== undefined && { payload: payload as object }) });

async function setup(): Promise<{ u: TestUser; bid: string; locationId: string }> {
  const u = await createUser(ctx.db);
  const { business, location } = await createBusiness(ctx.db, u.user.id);
  return { u, bid: business.id, locationId: location.id };
}

const everyDay = (opens: string, closes: string): WorkingHoursInterval[] =>
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: opens, closes_at: closes }));

describe('halls CRUD', () => {
  it('creates a hall with defaults in the first location (no working hours = closed)', async () => {
    const { u, bid, locationId } = await setup();
    const res = await req('POST', apiPaths.halls(bid), u.headers, { name: 'Большой зал' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      id: expect.any(String),
      location_id: locationId,
      name: 'Большой зал',
      description: null,
      capacity: null,
      area_m2: null,
      base_price_per_hour: 0,
      min_duration_min: 60,
      slot_step_min: 30,
      is_active: true,
      sort_order: 0,
      working_hours: [],
    });
  });

  it('creates with all fields and initial working hours (incl. 24:00 and several intervals per day), sorted', async () => {
    const { u, bid, locationId } = await setup();
    const hours: WorkingHoursInterval[] = [
      { weekday: 6, opens_at: '18:00', closes_at: '24:00' },
      { weekday: 1, opens_at: '14:00', closes_at: '22:00' },
      { weekday: 1, opens_at: '08:00', closes_at: '12:00' },
      { weekday: 6, opens_at: '10:00', closes_at: '18:00' }, // touching 18:00 is not an overlap
    ];
    const res = await req('POST', apiPaths.halls(bid), u.headers, {
      name: 'Малый',
      location_id: locationId,
      description: 'Зеркала, станок',
      capacity: 15,
      area_m2: 42.5,
      base_price_per_hour: 150000,
      min_duration_min: 90,
      slot_step_min: 15,
      is_active: false,
      sort_order: 3,
      working_hours: hours,
    });
    expect(res.statusCode).toBe(201);
    const hall = res.json();
    expect(hall).toMatchObject({
      capacity: 15,
      area_m2: 42.5,
      base_price_per_hour: 150000,
      slot_step_min: 15,
      is_active: false,
    });
    expect(hall.working_hours).toEqual([
      { weekday: 1, opens_at: '08:00', closes_at: '12:00' },
      { weekday: 1, opens_at: '14:00', closes_at: '22:00' },
      { weekday: 6, opens_at: '10:00', closes_at: '18:00' },
      { weekday: 6, opens_at: '18:00', closes_at: '24:00' },
    ]);
    const got = await req('GET', apiPaths.hall(bid, hall.id), u.headers);
    expect(got.json()).toEqual(hall);
  });

  it('rejects invalid bodies with 400', async () => {
    const { u, bid } = await setup();
    const bad = [
      {},
      { name: '' },
      { name: 'x', slot_step_min: 7 },
      { name: 'x', base_price_per_hour: -1 },
      { name: 'x', base_price_per_hour: 10.5 },
      { name: 'x', base_price_per_hour: 3_000_000_000 }, // above int4: was a 500
      { name: 'x', base_price_per_hour: 50_000_001 }, // 24 h of it would overflow the booking total
      { name: 'x', capacity: 0 },
      { name: 'x', capacity: 3_000_000_000 }, // int4 overflow in the DB → 400, not 500
      { name: 'x', min_duration_min: 0 },
      { name: 'x', working_hours: [{ weekday: 8, opens_at: '09:00', closes_at: '10:00' }] },
      { name: 'x', working_hours: [{ weekday: 1, opens_at: '10:00', closes_at: '09:00' }] },
      { name: 'x', working_hours: [{ weekday: 1, opens_at: '24:00', closes_at: '24:00' }] },
      { name: 'x', working_hours: [{ weekday: 1, opens_at: '9:00', closes_at: '10:00' }] },
      {
        name: 'x',
        working_hours: [
          { weekday: 2, opens_at: '09:00', closes_at: '13:00' },
          { weekday: 2, opens_at: '12:00', closes_at: '15:00' },
        ],
      },
    ];
    for (const body of bad) {
      const res = await req('POST', apiPaths.halls(bid), u.headers, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
    // nothing was created by the failed attempts
    const count = await ctx.db.selectFrom('halls').select('id').where('business_id', '=', bid).execute();
    expect(count).toHaveLength(0);
  });

  it('a hall created without sort_order goes to the end of the list (max + 1, inactive halls count)', async () => {
    const { u, bid } = await setup();
    const mk = (body: object) => req('POST', apiPaths.halls(bid), u.headers, body).then((r) => r.json());
    expect((await mk({ name: 'Первый' })).sort_order).toBe(0);
    await mk({ name: 'Поставлен на 5', sort_order: 5 });
    await mk({ name: 'Выключенный', sort_order: 7, is_active: false });
    const last = await mk({ name: 'Новый' });
    expect(last.sort_order).toBe(8);
    const names = (await req('GET', `${apiPaths.halls(bid)}?include_inactive=true`, u.headers))
      .json()
      .items.map((h: { name: string }) => h.name);
    expect(names.at(-1)).toBe('Новый');
    // other businesses' halls do not affect the position
    const other = await setup();
    expect(
      (await req('POST', apiPaths.halls(other.bid), other.u.headers, { name: 'Чужой' })).json().sort_order,
    ).toBe(0);
  });

  it('lists active halls ordered by sort_order, name; include_inactive and location filter', async () => {
    const { u, bid, locationId } = await setup();
    const other = (await req('POST', apiPaths.locations(bid), u.headers, { name: 'Второй адрес' })).json();
    const mk = (body: object) => req('POST', apiPaths.halls(bid), u.headers, body).then((r) => r.json());
    const c = await mk({ name: 'В', sort_order: 1 });
    const a = await mk({ name: 'Б', sort_order: 0 });
    const b = await mk({ name: 'А', sort_order: 1, location_id: other.id });
    const inactive = await mk({ name: 'Старый', is_active: false, sort_order: 0 });

    const ids = async (qs = '') =>
      (await req('GET', `${apiPaths.halls(bid)}${qs}`, u.headers))
        .json()
        .items.map((h: { id: string }) => h.id);
    expect(await ids()).toEqual([a.id, b.id, c.id]);
    expect(await ids('?include_inactive=true')).toEqual([a.id, inactive.id, b.id, c.id]);
    expect(await ids(`?location_id=${other.id}`)).toEqual([b.id]);
    expect(await ids(`?location_id=${locationId}&include_inactive=true`)).toEqual([a.id, inactive.id, c.id]);
    // working hours are included in the list
    await createHall(ctx.db, { id: bid }, { id: locationId }, { name: 'С часами' });
    const list = (await req('GET', apiPaths.halls(bid), u.headers)).json().items;
    expect(list.find((h: { name: string }) => h.name === 'С часами').working_hours).toHaveLength(7);
  });

  it('PATCH updates fields, moves between own locations; foreign/unknown location → 404', async () => {
    const { u, bid } = await setup();
    const hall = (await req('POST', apiPaths.halls(bid), u.headers, { name: 'Зал' })).json();
    const loc2 = (await req('POST', apiPaths.locations(bid), u.headers, { name: 'Другая' })).json();
    const res = await req('PATCH', apiPaths.hall(bid, hall.id), u.headers, {
      name: 'Переименован',
      location_id: loc2.id,
      description: null,
      is_active: false,
      base_price_per_hour: 99900,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      name: 'Переименован',
      location_id: loc2.id,
      is_active: false,
      base_price_per_hour: 99900,
    });

    const stranger = await setup();
    const foreignLoc = await req('PATCH', apiPaths.hall(bid, hall.id), u.headers, {
      location_id: stranger.locationId,
    });
    expect(foreignLoc.statusCode).toBe(404);
    const unchanged = await req('GET', apiPaths.hall(bid, hall.id), u.headers);
    expect(unchanged.json().location_id).toBe(loc2.id);

    const createForeign = await req('POST', apiPaths.halls(bid), u.headers, {
      name: 'x',
      location_id: stranger.locationId,
    });
    expect(createForeign.statusCode).toBe(404);

    const empty = await req('PATCH', apiPaths.hall(bid, hall.id), u.headers, {});
    expect(empty.statusCode).toBe(200);
    expect(
      (await req('PATCH', apiPaths.hall(bid, hall.id), u.headers, { slot_step_min: 45 })).statusCode,
    ).toBe(400);
  });

  it('DELETE: 204 without bookings (cascades working hours); with bookings → 409 HAS_DEPENDENTS', async () => {
    const { u, bid, locationId } = await setup();
    const free = await createHall(ctx.db, { id: bid }, { id: locationId });
    expect((await req('DELETE', apiPaths.hall(bid, free.id), u.headers)).statusCode).toBe(204);
    expect((await req('GET', apiPaths.hall(bid, free.id), u.headers)).statusCode).toBe(404);
    const leftovers = await ctx.db
      .selectFrom('hall_working_hours')
      .select('id')
      .where('hall_id', '=', free.id)
      .execute();
    expect(leftovers).toHaveLength(0);

    const busy = await createHall(ctx.db, { id: bid }, { id: locationId });
    await ctx.db
      .insertInto('bookings')
      .values({
        business_id: bid,
        hall_id: busy.id,
        client_name: 'К',
        client_phone: '+79990000000',
        starts_at: new Date('2030-01-01T10:00:00Z'),
        ends_at: new Date('2030-01-01T11:00:00Z'),
        status: 'cancelled',
        cancelled_at: new Date(),
        total_price: 0,
        source: 'admin',
        price_breakdown: '{}',
      })
      .execute();
    const res = await req('DELETE', apiPaths.hall(bid, busy.id), u.headers);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('HAS_DEPENDENTS');
    expect((await req('GET', apiPaths.hall(bid, busy.id), u.headers)).statusCode).toBe(200);
  });
});

describe('PUT working-hours', () => {
  it('replaces all intervals; empty list closes the hall', async () => {
    const { u, bid, locationId } = await setup();
    const hall = await createHall(ctx.db, { id: bid }, { id: locationId });
    const intervals: WorkingHoursInterval[] = [
      ...everyDay('09:00', '23:00').slice(0, 5),
      { weekday: 6, opens_at: '00:00', closes_at: '06:00' },
      { weekday: 6, opens_at: '10:00', closes_at: '24:00' },
    ];
    const res = await req('PUT', apiPaths.hallWorkingHours(bid, hall.id), u.headers, { intervals });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ hall_id: hall.id, intervals, affected_bookings: [] });
    const dto = (await req('GET', apiPaths.hall(bid, hall.id), u.headers)).json();
    expect(dto.working_hours).toEqual(intervals);

    const closed = await req('PUT', apiPaths.hallWorkingHours(bid, hall.id), u.headers, { intervals: [] });
    expect(closed.json().intervals).toEqual([]);
    expect((await req('GET', apiPaths.hall(bid, hall.id), u.headers)).json().working_hours).toEqual([]);
  });

  it('overlapping intervals on one weekday → 400 with details; old hours stay intact', async () => {
    const { u, bid, locationId } = await setup();
    const hall = await createHall(ctx.db, { id: bid }, { id: locationId });
    const before = (await req('GET', apiPaths.hall(bid, hall.id), u.headers)).json().working_hours;
    for (const intervals of [
      [
        { weekday: 3, opens_at: '09:00', closes_at: '12:00' },
        { weekday: 3, opens_at: '11:59', closes_at: '15:00' },
      ],
      [
        { weekday: 3, opens_at: '09:00', closes_at: '24:00' },
        { weekday: 3, opens_at: '10:00', closes_at: '11:00' }, // nested
      ],
      [
        { weekday: 3, opens_at: '09:00', closes_at: '12:00' },
        { weekday: 3, opens_at: '09:00', closes_at: '12:00' }, // duplicate
      ],
    ]) {
      const res = await req('PUT', apiPaths.hallWorkingHours(bid, hall.id), u.headers, { intervals });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { overlaps: [expect.objectContaining({ weekday: 3 })] },
      });
      expect(res.json().error.message).toContain('ср');
    }
    // same times on different weekdays is fine
    const ok = await req('PUT', apiPaths.hallWorkingHours(bid, hall.id), u.headers, {
      intervals: [
        { weekday: 3, opens_at: '09:00', closes_at: '12:00' },
        { weekday: 4, opens_at: '09:00', closes_at: '12:00' },
      ],
    });
    expect(ok.statusCode).toBe(200);
    expect(before).toHaveLength(7);
  });

  it('a failed replace does not wipe existing hours', async () => {
    const { u, bid, locationId } = await setup();
    const hall = await createHall(ctx.db, { id: bid }, { id: locationId });
    const res = await req('PUT', apiPaths.hallWorkingHours(bid, hall.id), u.headers, {
      intervals: [{ weekday: 1, opens_at: '12:00', closes_at: '10:00' }],
    });
    expect(res.statusCode).toBe(400);
    expect((await req('GET', apiPaths.hall(bid, hall.id), u.headers)).json().working_hours).toHaveLength(7);
  });

  it('concurrent replaces leave exactly one consistent schedule', async () => {
    const { u, bid, locationId } = await setup();
    const hall = await createHall(ctx.db, { id: bid }, { id: locationId });
    const variants = [everyDay('08:00', '20:00'), everyDay('10:00', '22:00'), everyDay('00:00', '24:00')];
    const results = await Promise.all(
      variants.map((intervals) =>
        req('PUT', apiPaths.hallWorkingHours(bid, hall.id), u.headers, { intervals }),
      ),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    const final = (await req('GET', apiPaths.hall(bid, hall.id), u.headers)).json().working_hours;
    expect(variants).toContainEqual(final);
  });

  it('unknown hall → 404', async () => {
    const { u, bid } = await setup();
    const res = await req(
      'PUT',
      apiPaths.hallWorkingHours(bid, '00000000-0000-4000-8000-000000000000'),
      u.headers,
      {
        intervals: [],
      },
    );
    expect(res.statusCode).toBe(404);
  });
});
