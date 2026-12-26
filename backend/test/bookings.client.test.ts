import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiPaths, type MyBookingDto } from '@hb/shared';
import { createHall, createTestContext, createUser, type TestContext } from './helpers';
import {
  adminCreate,
  bookingBody,
  DAY,
  keepSessionsAlive,
  msk,
  NOW,
  outboxFor,
  setupBusiness,
} from './bookings-fixtures';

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

async function client(name: string | null = 'Мария') {
  const u = await createUser(ctx.db, { name });
  await keepSessionsAlive(ctx.db);
  return u;
}

const clientBody = (hallId: string, from: string, to: string, extra: object = {}) => ({
  hall_id: hallId,
  starts_at: msk(DAY, from),
  ends_at: msk(DAY, to),
  ...extra,
});

describe('public business page', () => {
  it('returns business info, locations and only active halls with working hours; unknown slug → 404', async () => {
    const { business, location, hall } = await setupBusiness(ctx);
    await createHall(ctx.db, business, location, { name: 'Скрытый', is_active: false });
    const res = await ctx.app.inject({ method: 'GET', url: apiPaths.publicBusiness(business.slug) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      id: business.id,
      slug: business.slug,
      timezone: 'Europe/Moscow',
      currency: 'RUB',
    });
    expect(body.locations).toEqual([{ id: location.id, name: location.name, address: null }]);
    expect(body.halls.map((h: { id: string }) => h.id)).toEqual([hall.id]);
    expect(body.halls[0].working_hours).toHaveLength(7);
    expect(body.halls[0].working_hours[0]).toEqual({ weekday: 1, opens_at: '09:00', closes_at: '23:00' });
    const missing = await ctx.app.inject({ method: 'GET', url: apiPaths.publicBusiness('no-such-studio') });
    expect(missing.statusCode).toBe(404);
  });

  it('public availability exposes busy time but no client data', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '10:00', '12:00'),
      client_name: 'Секретный Клиент',
      comment: 'приватный комментарий',
    });
    const res = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.publicAvailability(business.slug)}?date=${DAY}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/Секретный|79990001122|приватный|client/);
    const h = res.json().halls[0];
    expect(h.busy).toEqual([{ starts_at: msk(DAY, '10:00'), ends_at: msk(DAY, '12:00') }]);
    expect(h.slots.filter((s: { available: boolean }) => !s.available)).toHaveLength(4);

    // closed day → no open intervals/slots; inactive or foreign hall → 404
    const closedHall = await createHall(
      ctx.db,
      business,
      { id: hall.location_id },
      { hours: [{ weekday: 1, opens_at: '10:00', closes_at: '12:00' }] },
    );
    const closed = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.publicAvailability(business.slug)}?date=${DAY}&hall_id=${closedHall.id}`,
    });
    expect(closed.json().halls[0]).toMatchObject({ open: [], slots: [] });
    const other = await setupBusiness(ctx);
    const foreign = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.publicAvailability(business.slug)}?date=${DAY}&hall_id=${other.hall.id}`,
    });
    expect(foreign.statusCode).toBe(404);
    const badDate = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.publicAvailability(business.slug)}?date=2030-13-01`,
    });
    expect(badDate.statusCode).toBe(400);
  });
});

describe('client booking', () => {
  it('requires auth', async () => {
    const { business, hall } = await setupBusiness(ctx);
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(business.slug),
      payload: clientBody(hall.id, '10:00', '11:00'),
    });
    expect(res.statusCode).toBe(401);
  });

  it('creates a confirmed client booking with the user phone; emits booking.created with source client', async () => {
    const { business, hall } = await setupBusiness(ctx);
    const me = await client();
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(business.slug),
      headers: me.headers,
      payload: clientBody(hall.id, '10:00', '11:30', { client_name: 'Другое имя', comment: 'Йога' }),
    });
    expect(res.statusCode).toBe(201);
    const dto = res.json<MyBookingDto>();
    expect(dto).toMatchObject({
      business: { id: business.id, slug: business.slug, name: business.name, timezone: 'Europe/Moscow' },
      hall: { id: hall.id, name: hall.name },
      status: 'confirmed',
      total_price: 150000,
      can_cancel: true,
      cancel_deadline: msk(DAY, '10:00'),
      comment: 'Йога',
    });
    const row = await ctx.db
      .selectFrom('bookings')
      .selectAll()
      .where('id', '=', dto.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      source: 'client',
      client_user_id: me.user.id,
      client_phone: me.user.phone,
      client_name: 'Мария',
    });
    const events = await outboxFor(ctx.db, dto.id);
    expect(events.map((e) => [e.type, e.source])).toEqual([['booking.created', 'client']]);

    const clash = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(business.slug),
      headers: me.headers,
      payload: clientBody(hall.id, '11:00', '12:00'),
    });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe('SLOT_TAKEN');
    const outside = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(business.slug),
      headers: me.headers,
      payload: clientBody(hall.id, '07:00', '08:00'),
    });
    expect(outside.json().error.code).toBe('OUTSIDE_WORKING_HOURS');
  });

  it('one client cannot fill a whole business: live future bookings per client are capped', async () => {
    const { business, hall } = await setupBusiness(ctx);
    const me = await client();
    const max = ctx.config.CLIENT_MAX_ACTIVE_BOOKINGS;
    const book = (i: number) => {
      const date = new Date(Date.UTC(2030, 1, 1) + i * 86_400_000).toISOString().slice(0, 10);
      return ctx.app.inject({
        method: 'POST',
        url: apiPaths.publicBookings(business.slug),
        headers: me.headers,
        payload: { hall_id: hall.id, starts_at: msk(date, '10:00'), ends_at: msk(date, '11:00') },
      });
    };
    for (let i = 0; i < max; i += 1) expect((await book(i)).statusCode).toBe(201);
    const over = await book(max);
    expect(over.statusCode).toBe(422);
    expect(over.json().error).toMatchObject({ code: 'BOOKING_LIMIT', details: { max_active_bookings: max } });
    // Cancelling one frees a place; the admin is never limited.
    const mine = await ctx.app.inject({ method: 'GET', url: apiPaths.myBookings, headers: me.headers });
    const first = mine.json().items[0].id as string;
    await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(first),
      headers: me.headers,
      payload: {},
    });
    expect((await book(max)).statusCode).toBe(201);
  });

  it('saves the name for a user without one; asks for a name when missing', async () => {
    const { business, hall } = await setupBusiness(ctx);
    const anon = await client(null);
    const noName = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(business.slug),
      headers: anon.headers,
      payload: clientBody(hall.id, '10:00', '11:00'),
    });
    expect(noName.statusCode).toBe(400);
    const ok = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(business.slug),
      headers: anon.headers,
      payload: clientBody(hall.id, '10:00', '11:00', { client_name: 'Олег' }),
    });
    expect(ok.statusCode).toBe(201);
    const user = await ctx.db
      .selectFrom('users')
      .select('name')
      .where('id', '=', anon.user.id)
      .executeTakeFirstOrThrow();
    expect(user.name).toBe('Олег');
  });

  it('inactive hall → 422, hall of another business → 404', async () => {
    const { business, location } = await setupBusiness(ctx);
    const inactive = await createHall(ctx.db, business, location, { is_active: false });
    const other = await setupBusiness(ctx);
    const me = await client();
    const a = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(business.slug),
      headers: me.headers,
      payload: clientBody(inactive.id, '10:00', '11:00'),
    });
    expect(a.json().error.code).toBe('HALL_INACTIVE');
    const b = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(business.slug),
      headers: me.headers,
      payload: clientBody(other.hall.id, '10:00', '11:00'),
    });
    expect(b.statusCode).toBe(404);
  });
});

describe('/me bookings', () => {
  it('lists own bookings across businesses (incl. ones an admin made for my phone), never others', async () => {
    const s1 = await setupBusiness(ctx);
    const s2 = await setupBusiness(ctx);
    const me = await client();
    const someone = await client();
    for (const s of [s1, s2]) {
      const r = await ctx.app.inject({
        method: 'POST',
        url: apiPaths.publicBookings(s.business.slug),
        headers: me.headers,
        payload: clientBody(s.hall.id, '10:00', '11:00'),
      });
      expect(r.statusCode).toBe(201);
    }
    // made by an admin for my phone (before/without linking)
    await ctx.db
      .updateTable('users')
      .set({ phone: '+79995550000' })
      .where('id', '=', someone.user.id)
      .execute();
    const byAdmin = await adminCreate(ctx, s1.owner.headers, s1.business.id, {
      ...bookingBody(s1.hall.id, DAY, '14:00', '15:00'),
      client_phone: me.user.phone,
    });
    expect(byAdmin.json().client_user_id).toBe(me.user.id);
    await ctx.db
      .updateTable('bookings')
      .set({ client_user_id: null })
      .where('id', '=', byAdmin.json().id)
      .execute();
    // someone else's booking
    await adminCreate(ctx, s1.owner.headers, s1.business.id, {
      ...bookingBody(s1.hall.id, DAY, '16:00', '17:00'),
      client_phone: '+79995550000',
    });

    const res = await ctx.app.inject({ method: 'GET', url: apiPaths.myBookings, headers: me.headers });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as MyBookingDto[];
    expect(items).toHaveLength(3);
    expect(new Set(items.map((i) => i.business.id))).toEqual(new Set([s1.business.id, s2.business.id]));
    const others = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.myBookings,
      headers: someone.headers,
    });
    expect(others.json().items).toHaveLength(1);
    const anon = await ctx.app.inject({ method: 'GET', url: apiPaths.myBookings });
    expect(anon.statusCode).toBe(401);
  });

  it('scope=upcoming|past splits by end time', async () => {
    const s = await setupBusiness(ctx);
    const me = await client();
    for (const [from, to] of [
      ['10:00', '11:00'],
      ['15:00', '16:00'],
    ]) {
      await ctx.app.inject({
        method: 'POST',
        url: apiPaths.publicBookings(s.business.slug),
        headers: me.headers,
        payload: clientBody(s.hall.id, from!, to!),
      });
    }
    ctx.clock.current = new Date(msk(DAY, '12:00'));
    const up = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.myBookings}?scope=upcoming`,
      headers: me.headers,
    });
    const past = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.myBookings}?scope=past`,
      headers: me.headers,
    });
    expect(up.json().items.map((i: MyBookingDto) => i.starts_at)).toEqual([msk(DAY, '15:00')]);
    expect(past.json().items.map((i: MyBookingDto) => i.starts_at)).toEqual([msk(DAY, '10:00')]);
    expect(past.json().items[0].can_cancel).toBe(false);
  });

  it('cancels own booking (frees slot, booking.cancelled from client); others → 404; twice → 409', async () => {
    const s = await setupBusiness(ctx);
    const me = await client();
    const intruder = await client();
    const b = (
      await ctx.app.inject({
        method: 'POST',
        url: apiPaths.publicBookings(s.business.slug),
        headers: me.headers,
        payload: clientBody(s.hall.id, '10:00', '11:00'),
      })
    ).json<MyBookingDto>();
    const foreign = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(b.id),
      headers: intruder.headers,
    });
    expect(foreign.statusCode).toBe(404);
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(b.id),
      headers: me.headers,
      payload: { reason: 'Не смогу' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'cancelled', can_cancel: false, cancel_deadline: null });
    const row = await ctx.db
      .selectFrom('bookings')
      .selectAll()
      .where('id', '=', b.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ cancelled_by: 'client', cancel_reason: 'Не смогу' });
    expect((await outboxFor(ctx.db, b.id)).map((e) => [e.type, e.source])).toEqual([
      ['booking.created', 'client'],
      ['booking.cancelled', 'client'],
    ]);
    const twice = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(b.id),
      headers: me.headers,
    });
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.code).toBe('INVALID_TRANSITION');
    // slot is free again
    const rebook = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(s.business.slug),
      headers: intruder.headers,
      payload: clientBody(s.hall.id, '10:00', '11:00'),
    });
    expect(rebook.statusCode).toBe(201);
  });

  it('respects cancel_policy_hours (422 CANCEL_POLICY after the deadline; can_cancel reflects it)', async () => {
    const s = await setupBusiness(ctx, { cancel_policy_hours: 24 });
    const me = await client();
    const b = (
      await ctx.app.inject({
        method: 'POST',
        url: apiPaths.publicBookings(s.business.slug),
        headers: me.headers,
        payload: clientBody(s.hall.id, '10:00', '11:00'),
      })
    ).json<MyBookingDto>();
    expect(b.cancel_deadline).toBe(msk('2030-01-07', '10:00'));
    expect(b.can_cancel).toBe(true);

    ctx.clock.current = new Date(msk('2030-01-07', '10:01'));
    const list = await ctx.app.inject({ method: 'GET', url: apiPaths.myBookings, headers: me.headers });
    expect(list.json().items[0].can_cancel).toBe(false);
    const late = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(b.id),
      headers: me.headers,
    });
    expect(late.statusCode).toBe(422);
    expect(late.json().error).toMatchObject({ code: 'CANCEL_POLICY', details: { cancel_policy_hours: 24 } });

    // exactly at the deadline is still allowed
    ctx.clock.current = new Date(msk('2030-01-07', '10:00'));
    const ok = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(b.id),
      headers: me.headers,
    });
    expect(ok.statusCode).toBe(200);
  });

  it('with no policy a started booking cannot be cancelled by the client', async () => {
    const s = await setupBusiness(ctx);
    const me = await client();
    const b = (
      await ctx.app.inject({
        method: 'POST',
        url: apiPaths.publicBookings(s.business.slug),
        headers: me.headers,
        payload: clientBody(s.hall.id, '10:00', '11:00'),
      })
    ).json<MyBookingDto>();
    ctx.clock.current = new Date(msk(DAY, '10:00'));
    const res = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(b.id),
      headers: me.headers,
    });
    expect(res.json().error.code).toBe('CANCEL_POLICY');
  });
});
