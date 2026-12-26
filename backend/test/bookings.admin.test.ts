import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiPaths, MAX_PRICE_PER_HOUR, type AdminUpdateBookingResponse, type BookingDto } from '@hb/shared';
import { createBusiness, createHall, createTestContext, createUser, type TestContext } from './helpers';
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

describe('admin create booking', () => {
  it('creates a confirmed booking with server-side price and a booking.created outbox event', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const res = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '10:00', '12:00'),
      comment: 'Репетиция',
    });
    expect(res.statusCode).toBe(201);
    const b = res.json<BookingDto>();
    expect(b).toMatchObject({
      business_id: business.id,
      hall_id: hall.id,
      starts_at: '2030-01-08T07:00:00.000Z',
      ends_at: '2030-01-08T09:00:00.000Z',
      status: 'confirmed',
      payment_status: 'unpaid',
      source: 'admin',
      client_phone: '+79990001122',
      total_price: 200000,
      version: 1,
      comment: 'Репетиция',
      cancelled_at: null,
    });
    expect(b.price_breakdown.total).toBe(200000);
    expect(res.headers.etag).toBe('"1"');
    const events = await outboxFor(ctx.db, b.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'booking.created', source: 'admin', business_id: business.id });
    expect((events[0]!.payload as { booking: { id: string } }).booking.id).toBe(b.id);
  });

  it('prices a booking that crosses a tariff boundary and applies a promo code (used_count++)', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    await ctx.db
      .insertInto('price_rules')
      .values({
        business_id: business.id,
        hall_id: null,
        name: 'Вечер',
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        time_from: '18:00',
        time_to: '23:00',
        price_per_hour: 150000,
      })
      .execute();
    const promo = await ctx.db
      .insertInto('promo_codes')
      .values({ business_id: business.id, code: 'SALE10', percent: 10, max_uses: 1 })
      .returningAll()
      .executeTakeFirstOrThrow();

    const res = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '17:00', '19:00'),
      promo_code: 'sale10',
    });
    expect(res.statusCode).toBe(201);
    const b = res.json<BookingDto>();
    expect(b.price_breakdown.subtotal).toBe(250000);
    expect(b.price_breakdown.lines.map((l) => l.price_per_hour)).toEqual([100000, 150000]);
    expect(b.total_price).toBe(225000);
    expect(b.promo_code_id).toBe(promo.id);
    const used = await ctx.db
      .selectFrom('promo_codes')
      .select('used_count')
      .where('id', '=', promo.id)
      .executeTakeFirstOrThrow();
    expect(used.used_count).toBe(1);

    // exhausted (max_uses = 1) → 422, nothing created
    const again = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '20:00', '21:00'),
      promo_code: 'SALE10',
    });
    expect(again.statusCode).toBe(422);
    expect(again.json().error).toMatchObject({
      code: 'PROMO_INVALID',
      message: 'Лимит использований промокода исчерпан',
      details: { reason: 'exhausted' },
    });
    const unknown = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '20:00', '21:00'),
      promo_code: 'NOPE',
    });
    expect(unknown.json().error).toMatchObject({
      code: 'PROMO_INVALID',
      message: 'Промокод не найден',
      details: { reason: 'not_found' },
    });
  });

  it('links the booking to a registered user with the same phone', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const client = await createUser(ctx.db);
    const res = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '10:00', '11:00'),
      client_phone: client.user.phone,
    });
    expect(res.json().client_user_id).toBe(client.user.id);
  });
});

describe('overlaps', () => {
  it('adjacent bookings are fine, overlapping ones are rejected with 409 SLOT_TAKEN', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    expect(
      (await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00')))
        .statusCode,
    ).toBe(201);
    // touching on both sides
    expect(
      (await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '12:00', '13:00')))
        .statusCode,
    ).toBe(201);
    expect(
      (await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '09:00', '10:00')))
        .statusCode,
    ).toBe(201);
    for (const [from, to] of [
      ['11:00', '12:00'], // inside
      ['09:30', '10:30'], // overlaps the start
      ['11:30', '13:30'], // overlaps the end and the next booking
      ['10:00', '12:00'], // identical
      ['09:00', '13:00'], // covers everything
    ] as const) {
      const res = await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, from, to));
      expect(res.statusCode, `${from}-${to}`).toBe(409);
      expect(res.json().error.code).toBe('SLOT_TAKEN');
    }
  });

  it('a different hall at the same time is fine', async () => {
    const { owner, business, location, hall } = await setupBusiness(ctx);
    const hall2 = await createHall(ctx.db, business, location, { name: 'Малый зал' });
    expect(
      (await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00')))
        .statusCode,
    ).toBe(201);
    expect(
      (await adminCreate(ctx, owner.headers, business.id, bookingBody(hall2.id, DAY, '10:00', '12:00')))
        .statusCode,
    ).toBe(201);
  });

  it('a cancelled booking does not block the slot (cancel frees time)', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const first = await adminCreate(
      ctx,
      owner.headers,
      business.id,
      bookingBody(hall.id, DAY, '10:00', '12:00'),
    );
    const blocked = await adminCreate(
      ctx,
      owner.headers,
      business.id,
      bookingBody(hall.id, DAY, '11:00', '12:00'),
    );
    expect(blocked.statusCode).toBe(409);
    const cancel = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.bookingCancel(business.id, first.json().id),
      headers: owner.headers,
      payload: { reason: 'Клиент передумал' },
    });
    expect(cancel.statusCode).toBe(200);
    const again = await adminCreate(
      ctx,
      owner.headers,
      business.id,
      bookingBody(hall.id, DAY, '10:00', '12:00'),
    );
    expect(again.statusCode).toBe(201);
  });
});

describe('slot validation', () => {
  it('rejects time outside working hours', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    for (const [from, to] of [
      ['08:00', '09:00'],
      ['08:30', '10:00'],
      ['22:30', '23:30'],
    ] as const) {
      const res = await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, from, to));
      expect(res.statusCode, `${from}-${to}`).toBe(422);
      expect(res.json().error.code).toBe('OUTSIDE_WORKING_HOURS');
    }
    // last hour of the day is fine
    expect(
      (await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '22:00', '23:00')))
        .statusCode,
    ).toBe(201);
  });

  it('rejects a closed weekday; allows spanning adjacent intervals and midnight (24:00 + 00:00)', async () => {
    const { owner, business, location } = await setupBusiness(ctx);
    const hall = await createHall(ctx.db, business, location, {
      hours: [
        { weekday: 2, opens_at: '09:00', closes_at: '12:00' },
        { weekday: 2, opens_at: '12:00', closes_at: '14:00' },
        { weekday: 2, opens_at: '20:00', closes_at: '24:00' },
        { weekday: 3, opens_at: '00:00', closes_at: '02:00' },
      ],
    });
    const closed = await adminCreate(
      ctx,
      owner.headers,
      business.id,
      bookingBody(hall.id, '2030-01-10', '10:00', '11:00'),
    );
    expect(closed.json().error.code).toBe('OUTSIDE_WORKING_HOURS');
    expect(
      (await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '11:00', '13:00')))
        .statusCode,
    ).toBe(201);
    const gap = await adminCreate(
      ctx,
      owner.headers,
      business.id,
      bookingBody(hall.id, DAY, '13:00', '15:00'),
    );
    expect(gap.json().error.code).toBe('OUTSIDE_WORKING_HOURS');
    const overnight = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '23:00', '23:00'),
      ends_at: msk('2030-01-09', '01:00'),
    });
    expect(overnight.statusCode).toBe(201);
    const tooLate = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '23:00', '23:00'),
      starts_at: msk('2030-01-09', '01:00'),
      ends_at: msk('2030-01-09', '03:00'),
    });
    expect(tooLate.json().error.code).toBe('OUTSIDE_WORKING_HOURS');
  });

  it('enforces min duration, step multiples and the step grid', async () => {
    const { owner, business, location } = await setupBusiness(ctx);
    const hall = await createHall(ctx.db, business, location, { min_duration_min: 60, slot_step_min: 30 });
    const cases: [string, string, string][] = [
      ['10:00', '10:30', 'INVALID_DURATION'], // below min
      ['10:00', '11:15', 'INVALID_DURATION'], // not a multiple of 30
      ['10:15', '11:15', 'INVALID_DURATION'], // off the 30-min grid
      ['11:00', '10:00', 'INVALID_DURATION'], // ends before start
    ];
    for (const [from, to, code] of cases) {
      const res = await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, from, to));
      expect(res.statusCode, `${from}-${to}`).toBe(422);
      expect(res.json().error.code).toBe(code);
    }
    expect(
      (await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:30', '12:00')))
        .statusCode,
    ).toBe(201);
  });

  it('rejects past time, inactive halls and foreign halls', async () => {
    const { owner, business, location, hall } = await setupBusiness(ctx);
    ctx.clock.current = new Date(msk(DAY, '10:15'));
    const past = await adminCreate(
      ctx,
      owner.headers,
      business.id,
      bookingBody(hall.id, DAY, '10:00', '11:00'),
    );
    expect(past.statusCode).toBe(422);
    expect(past.json().error.code).toBe('IN_PAST');
    ctx.clock.current = NOW;

    const inactive = await createHall(ctx.db, business, location, { is_active: false });
    const res = await adminCreate(
      ctx,
      owner.headers,
      business.id,
      bookingBody(inactive.id, DAY, '10:00', '11:00'),
    );
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('HALL_INACTIVE');

    const other = await setupBusiness(ctx);
    const foreign = await adminCreate(
      ctx,
      owner.headers,
      business.id,
      bookingBody(other.hall.id, DAY, '10:00', '11:00'),
    );
    expect(foreign.statusCode).toBe(404);
  });

  it('validates the body with 400', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const res = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '10:00', '11:00'),
      client_phone: 'abc',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('tenant isolation', () => {
  it('non-members get 404 for every booking route; anonymous 401', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const b = (
      await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '11:00'))
    ).json();
    const stranger = await createUser(ctx.db);
    await createBusiness(ctx.db, stranger.user.id);
    await keepSessionsAlive(ctx.db);
    const calls = [
      { method: 'GET' as const, url: apiPaths.booking(business.id, b.id) },
      {
        method: 'PATCH' as const,
        url: apiPaths.booking(business.id, b.id),
        payload: { version: 1, comment: 'x' },
      },
      { method: 'POST' as const, url: apiPaths.bookingCancel(business.id, b.id), payload: {} },
      {
        method: 'PATCH' as const,
        url: apiPaths.bookingPaymentStatus(business.id, b.id),
        payload: { payment_status: 'paid' },
      },
      {
        method: 'GET' as const,
        url: `${apiPaths.bookings(business.id)}?from=${msk(DAY, '00:00')}&to=${msk('2030-01-09', '00:00')}`,
      },
      { method: 'GET' as const, url: `${apiPaths.adminAvailability(business.id)}?date=${DAY}` },
    ];
    for (const call of calls) {
      const res = await ctx.app.inject({ ...call, headers: stranger.headers });
      expect(res.statusCode, `${call.method} ${call.url}`).toBe(404);
      const anon = await ctx.app.inject(call);
      expect(anon.statusCode).toBe(401);
    }
  });

  it("a member cannot reach another business's booking through their own business id", async () => {
    const a = await setupBusiness(ctx);
    const bb = await setupBusiness(ctx);
    const foreign = (
      await adminCreate(ctx, bb.owner.headers, bb.business.id, bookingBody(bb.hall.id, DAY, '10:00', '11:00'))
    ).json();
    const res = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.booking(a.business.id, foreign.id),
      headers: a.owner.headers,
    });
    expect(res.statusCode).toBe(404);
    const cancel = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.bookingCancel(a.business.id, foreign.id),
      headers: a.owner.headers,
      payload: {},
    });
    expect(cancel.statusCode).toBe(404);
  });
});

describe('move / edit with optimistic locking', () => {
  it('moves a booking, re-prices it, bumps the version and emits booking.updated with previous values', async () => {
    const { owner, business, location, hall } = await setupBusiness(ctx);
    const hall2 = await createHall(ctx.db, business, location, { name: 'Малый', base_price_per_hour: 50000 });
    const b = (
      await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00'))
    ).json();
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(business.id, b.id),
      headers: owner.headers,
      payload: { version: 1, hall_id: hall2.id, starts_at: msk(DAY, '14:00') },
    });
    expect(res.statusCode).toBe(200);
    const moved = res.json<AdminUpdateBookingResponse>();
    expect(moved).toMatchObject({
      hall_id: hall2.id,
      starts_at: msk(DAY, '14:00'),
      ends_at: msk(DAY, '16:00'), // duration kept
      total_price: 100000,
      version: 2,
    });
    expect(res.headers.etag).toBe('"2"');
    // The re-price is reported so the UI can warn (surcharge / refund), here for an unpaid booking.
    expect(moved.price_change).toEqual({ previous_total: 200000, new_total: 100000, paid: false });
    const events = await outboxFor(ctx.db, b.id);
    expect(events.map((e) => e.type)).toEqual(['booking.created', 'booking.updated']);
    const payload = events[1]!.payload as { previous: Record<string, unknown>; booking: { version: number } };
    expect(payload.previous).toEqual({
      hall_id: hall.id,
      starts_at: msk(DAY, '10:00'),
      ends_at: msk(DAY, '12:00'),
      total_price: 200000,
    });
    expect(payload.booking.version).toBe(2);
  });

  it('moving a paid booking reports the price difference; edits that keep the price report nothing', async () => {
    const { owner, business, location, hall } = await setupBusiness(ctx);
    const cheap = await createHall(ctx.db, business, location, {
      name: 'Дешёвый',
      base_price_per_hour: 50000,
    });
    const b = (
      await adminCreate(ctx, owner.headers, business.id, {
        ...bookingBody(hall.id, DAY, '10:00', '12:00'),
        payment_status: 'paid',
      })
    ).json<BookingDto>();
    const comment = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(business.id, b.id),
      headers: owner.headers,
      payload: { version: 1, comment: 'без изменения цены' },
    });
    expect(comment.json().price_change).toBeUndefined();
    const moved = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(business.id, b.id),
      headers: owner.headers,
      payload: { version: 2, hall_id: cheap.id },
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({
      payment_status: 'paid',
      total_price: 100000,
      price_change: { previous_total: 200000, new_total: 100000, paid: true },
    });
  });

  it('stale version → 409 VERSION_CONFLICT with current_version; If-Match works; version required', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const b = (
      await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00'))
    ).json();
    const url = apiPaths.booking(business.id, b.id);
    const ok = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: { ...owner.headers, 'if-match': '"1"' },
      payload: { comment: 'Первое изменение' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().version).toBe(2);
    const stale = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 1, comment: 'x' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({ code: 'VERSION_CONFLICT', details: { current_version: 2 } });
    const missing = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { comment: 'x' },
    });
    expect(missing.statusCode).toBe(400);
    const badHeader = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: { ...owner.headers, 'if-match': 'abc' },
      payload: {},
    });
    expect(badHeader.statusCode).toBe(400);
  });

  it('moving onto another booking → 409 SLOT_TAKEN, outside hours → 422; booking unchanged', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00'));
    const b = (
      await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '14:00', '15:00'))
    ).json();
    const url = apiPaths.booking(business.id, b.id);
    const clash = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 1, starts_at: msk(DAY, '11:00'), ends_at: msk(DAY, '12:00') },
    });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe('SLOT_TAKEN');
    const late = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 1, starts_at: msk(DAY, '22:30') },
    });
    expect(late.json().error.code).toBe('OUTSIDE_WORKING_HOURS');
    // moving within its own current slot (overlapping itself) is fine
    const self = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 1, starts_at: msk(DAY, '14:30') },
    });
    expect(self.statusCode).toBe(200);
    expect((await outboxFor(ctx.db, b.id)).map((e) => e.type)).toEqual([
      'booking.created',
      'booking.updated',
    ]);
  });

  it('a no-op patch does not bump the version or emit an event; cancelled bookings cannot be edited', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const b = (
      await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00'))
    ).json();
    const url = apiPaths.booking(business.id, b.id);
    const noop = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 1, client_name: 'Анна', starts_at: b.starts_at },
    });
    expect(noop.json().version).toBe(1);
    expect(await outboxFor(ctx.db, b.id)).toHaveLength(1);
    await ctx.app.inject({
      method: 'POST',
      url: apiPaths.bookingCancel(business.id, b.id),
      headers: owner.headers,
      payload: {},
    });
    const edit = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 2, comment: 'x' },
    });
    expect(edit.statusCode).toBe(409);
    expect(edit.json().error.code).toBe('INVALID_TRANSITION');
  });
});

describe('money bounds', () => {
  it('the most expensive allowed hall still books a full day: quote and booking agree, no 500', async () => {
    const { owner, business, location } = await setupBusiness(ctx);
    const create = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.halls(business.id),
      headers: owner.headers,
      payload: {
        name: 'Дворец',
        base_price_per_hour: MAX_PRICE_PER_HOUR,
        location_id: location.id,
        min_duration_min: 60,
        working_hours: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
          weekday,
          opens_at: '00:00',
          closes_at: '24:00',
        })),
      },
    });
    expect(create.statusCode, create.body).toBe(201);
    const hallId = create.json().id as string;
    const body = { hall_id: hallId, starts_at: msk(DAY, '00:00'), ends_at: msk('2030-01-09', '00:00') };
    const quote = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.adminQuote(business.id),
      headers: owner.headers,
      payload: body,
    });
    expect(quote.statusCode, quote.body).toBe(200);
    const booking = await adminCreate(ctx, owner.headers, business.id, {
      ...body,
      client_name: 'Олигарх',
      client_phone: '+79990001122',
    });
    expect(booking.statusCode, booking.body).toBe(201);
    expect(booking.json().total_price).toBe(quote.json().total);
    expect(booking.json().total_price).toBe(24 * MAX_PRICE_PER_HOUR);
  });
});

describe('promo codes and cancellation', () => {
  it('cancelling a booking gives its promo code use back, so a single-use code can be used again', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    await ctx.db
      .insertInto('promo_codes')
      .values({ business_id: business.id, code: 'ONCE', percent: 10, max_uses: 1 })
      .execute();
    const used = async () =>
      (
        await ctx.db
          .selectFrom('promo_codes')
          .select('used_count')
          .where('business_id', '=', business.id)
          .executeTakeFirstOrThrow()
      ).used_count;
    const b = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '10:00', '11:00'),
      promo_code: 'ONCE',
    });
    expect(b.statusCode, b.body).toBe(201);
    expect(await used()).toBe(1);
    const cancel = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.bookingCancel(business.id, b.json().id),
      headers: owner.headers,
      payload: {},
    });
    expect(cancel.statusCode).toBe(200);
    expect(await used()).toBe(0);
    const again = await adminCreate(ctx, owner.headers, business.id, {
      ...bookingBody(hall.id, DAY, '10:00', '11:00'),
      promo_code: 'ONCE',
    });
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json().promo_code_id).not.toBeNull();
    expect(await used()).toBe(1);
  });
});

describe('editing a session that has already started', () => {
  it('extends or moves an ongoing booking to another hall; newly occupied past time is still rejected', async () => {
    const { owner, business, location, hall } = await setupBusiness(ctx);
    const hall2 = await createHall(ctx.db, business, location, { name: 'Запасной' });
    const b = (
      await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00'))
    ).json<BookingDto>();
    const url = apiPaths.booking(business.id, b.id);
    ctx.clock.current = new Date(msk(DAY, '11:00')); // session in progress
    const extend = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 1, ends_at: msk(DAY, '12:30') },
    });
    expect(extend.statusCode, extend.body).toBe(200);
    expect(extend.json()).toMatchObject({
      starts_at: msk(DAY, '10:00'),
      ends_at: msk(DAY, '12:30'),
      version: 2,
    });

    const swap = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 2, hall_id: hall2.id },
    });
    expect(swap.statusCode, swap.body).toBe(200);
    expect(swap.json()).toMatchObject({ hall_id: hall2.id, starts_at: msk(DAY, '10:00') });

    // Moving the start (to another past or present-overlapping time) is creating new past time → 422.
    const shift = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 3, starts_at: msk(DAY, '09:30'), ends_at: msk(DAY, '12:30') },
    });
    expect(shift.json().error.code).toBe('IN_PAST');
    // Shrinking it so that it ends before now is not an "ongoing" booking any more.
    const shrink = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 3, ends_at: msk(DAY, '11:00') },
    });
    expect(shrink.json().error.code).toBe('IN_PAST');
    // A finished booking cannot be re-opened by extending it.
    ctx.clock.current = new Date(msk(DAY, '13:00'));
    const late = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { version: 3, ends_at: msk(DAY, '14:00') },
    });
    expect(late.json().error.code).toBe('IN_PAST');
  });
});

describe('cancel and payment status', () => {
  it('cancels once (booking.cancelled event), second cancel → 409; list hides cancelled unless asked', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const b = (
      await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00'))
    ).json();
    const cancel = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.bookingCancel(business.id, b.id),
      headers: owner.headers,
      payload: { reason: 'Болезнь', version: 1 },
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json()).toMatchObject({
      status: 'cancelled',
      cancelled_by: 'admin',
      cancel_reason: 'Болезнь',
      version: 2,
    });
    expect(cancel.json().cancelled_at).toBe(NOW.toISOString());
    const events = await outboxFor(ctx.db, b.id);
    expect(events.map((e) => e.type)).toEqual(['booking.created', 'booking.cancelled']);
    expect((events[1]!.payload as { previous: object }).previous).toMatchObject({ status: 'confirmed' });

    const twice = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.bookingCancel(business.id, b.id),
      headers: owner.headers,
    });
    expect(twice.statusCode, twice.body).toBe(409);
    expect(twice.json().error.code).toBe('INVALID_TRANSITION');

    const range = `from=${msk(DAY, '00:00')}&to=${msk('2030-01-09', '00:00')}`;
    const list = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.bookings(business.id)}?${range}`,
      headers: owner.headers,
    });
    expect(list.json().items).toHaveLength(0);
    const all = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.bookings(business.id)}?${range}&include_cancelled=true`,
      headers: owner.headers,
    });
    expect(all.json().items.map((x: BookingDto) => x.id)).toEqual([b.id]);
  });

  it('updates payment status (event + version) and treats the same value as a no-op', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const b = (
      await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00'))
    ).json();
    const url = apiPaths.bookingPaymentStatus(business.id, b.id);
    const paid = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { payment_status: 'paid' },
    });
    expect(paid.statusCode).toBe(200);
    expect(paid.json()).toMatchObject({ payment_status: 'paid', version: 2 });
    const same = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { payment_status: 'paid' },
    });
    expect(same.json().version).toBe(2);
    const stale = await ctx.app.inject({
      method: 'PATCH',
      url,
      headers: owner.headers,
      payload: { payment_status: 'refunded', version: 1 },
    });
    expect(stale.json().error.code).toBe('VERSION_CONFLICT');
    const events = await outboxFor(ctx.db, b.id);
    expect(events.map((e) => e.type)).toEqual(['booking.created', 'booking.updated']);
    expect((events[1]!.payload as { previous: object }).previous).toEqual({ payment_status: 'unpaid' });
  });
});

describe('list and availability', () => {
  it('lists bookings overlapping a range, filtered by hall; validates the range', async () => {
    const { owner, business, location, hall } = await setupBusiness(ctx);
    const hall2 = await createHall(ctx.db, business, location);
    await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '12:00'));
    await adminCreate(ctx, owner.headers, business.id, bookingBody(hall2.id, DAY, '10:00', '12:00'));
    await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, '2030-01-09', '10:00', '12:00'));
    const url = (q: string) => `${apiPaths.bookings(business.id)}?${q}`;
    const day = await ctx.app.inject({
      method: 'GET',
      url: url(`from=${msk(DAY, '11:00')}&to=${msk(DAY, '23:59')}`),
      headers: owner.headers,
    });
    expect(day.json().items).toHaveLength(2);
    const one = await ctx.app.inject({
      method: 'GET',
      url: url(`from=${msk(DAY, '00:00')}&to=${msk('2030-01-10', '00:00')}&hall_id=${hall.id}`),
      headers: owner.headers,
    });
    expect(one.json().items).toHaveLength(2);
    const bad = await ctx.app.inject({
      method: 'GET',
      url: url(`from=${msk(DAY, '11:00')}&to=${msk(DAY, '10:00')}`),
      headers: owner.headers,
    });
    expect(bad.statusCode).toBe(400);
  });

  it('admin availability: open interval, slot grid, busy and per-slot price', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    await ctx.db
      .insertInto('price_rules')
      .values({
        business_id: business.id,
        hall_id: hall.id,
        weekdays: [2],
        time_from: '18:00',
        time_to: '23:00',
        price_per_hour: 150000,
      })
      .execute();
    await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '11:00'));
    ctx.clock.current = new Date(msk(DAY, '09:40'));
    const res = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.adminAvailability(business.id)}?date=${DAY}`,
      headers: owner.headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.timezone).toBe('Europe/Moscow');
    const h = body.halls[0];
    expect(h.open).toEqual([{ starts_at: msk(DAY, '09:00'), ends_at: msk(DAY, '23:00') }]);
    expect(h.busy).toEqual([{ starts_at: msk(DAY, '10:00'), ends_at: msk(DAY, '11:00') }]);
    expect(h.slots).toHaveLength(28);
    const slot = (hm: string) => h.slots.find((s: { starts_at: string }) => s.starts_at === msk(DAY, hm));
    expect(slot('09:00').available).toBe(false); // past
    expect(slot('09:30').available).toBe(false); // started already
    expect(slot('10:00').available).toBe(false); // busy
    expect(slot('10:30').available).toBe(false);
    expect(slot('11:00').available).toBe(true);
    expect(slot('17:30').price_per_hour).toBe(100000);
    expect(slot('18:00').price_per_hour).toBe(150000);
  });
});
