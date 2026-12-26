/**
 * Booking / auth regressions of review round 2: ownership follows client_phone, a move keeps the redeemed promo's
 * terms, promo codes cannot be enumerated through client bookings, sign-ups per address are capped, hall changes
 * report stranded bookings and do not block editing them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { PROMO_TRIES_PER_MINUTE } from '../src/lib/limiters';
import {
  adminCreate,
  bookingBody,
  DAY,
  keepSessionsAlive,
  msk,
  NOW,
  setupBusiness,
} from './bookings-fixtures';
import { createTestContext, createUser, type TestContext } from './helpers';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext({ SIGNUPS_PER_IP_PER_HOUR: 3, OTP_REQUESTS_PER_IP: 8 });
});
afterAll(async () => {
  await ctx?.close();
});
beforeEach(async () => {
  ctx.clock.current = NOW;
  await ctx.db.deleteFrom('rate_limits').execute();
});

describe('client_phone change moves ownership', () => {
  it('the previous client loses the booking (404 on /me cancel); the new phone owner gets it', async () => {
    const t = await setupBusiness(ctx);
    const a = await createUser(ctx.db, { phone: '+79991110001' });
    const b = await createUser(ctx.db, { phone: '+79991110002' });
    await keepSessionsAlive(ctx.db);
    const created = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '10:00', '11:00', { client_phone: '+79991110001' }),
    );
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().client_user_id).toBe(a.user.id);
    const id = created.json().id as string;

    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, id),
      headers: t.owner.headers,
      payload: { version: 1, client_phone: '+79991110002', client_name: 'Другой' },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json()).toMatchObject({ client_user_id: b.user.id, client_phone: '+79991110002' });

    const mine = async (u: { headers: { authorization: string } }) =>
      (
        await ctx.app.inject({ method: 'GET', url: `${apiPaths.myBookings}?scope=all`, headers: u.headers })
      ).json().items as { id: string }[];
    expect((await mine(a)).map((x) => x.id)).not.toContain(id);
    expect((await mine(b)).map((x) => x.id)).toContain(id);
    const steal = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.myBookingCancel(id),
      headers: a.headers,
    });
    expect(steal.statusCode).toBe(404);

    // A phone nobody registered yet: unlinked, so its future owner gets it by the phone rule.
    const unlinked = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, id),
      headers: t.owner.headers,
      payload: { version: 2, client_phone: '+79991110003' },
    });
    expect(unlinked.json()).toMatchObject({ client_user_id: null, client_phone: '+79991110003' });
    expect((await mine(b)).map((x) => x.id)).not.toContain(id);
    const c = await createUser(ctx.db, { phone: '+79991110003' });
    await keepSessionsAlive(ctx.db);
    expect((await mine(c)).map((x) => x.id)).toContain(id);
    // The change is one event that carries the previous owner.
    const ev = await ctx.db
      .selectFrom('outbox_events')
      .select('payload')
      .where('aggregate_id', '=', id)
      .orderBy('seq', 'desc')
      .executeTakeFirstOrThrow();
    expect((ev.payload as { previous: Record<string, unknown> }).previous).toMatchObject({
      client_user_id: b.user.id,
      client_phone: '+79991110002',
    });
  });
});

describe('a move keeps the promo terms the booking was granted', () => {
  it('editing or deleting the promo afterwards does not change the discount of a moved booking', async () => {
    const t = await setupBusiness(ctx);
    const promo = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.promoCodes(t.business.id),
      headers: t.owner.headers,
      payload: { code: 'P10', percent: 10 },
    });
    expect(promo.statusCode, promo.body).toBe(201);
    const created = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '10:00', '11:00', { promo_code: 'P10' }),
    );
    expect(created.json().total_price).toBe(90_000);

    await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.promoCode(t.business.id, promo.json().id),
      headers: t.owner.headers,
      payload: { percent: 90 },
    });
    const moved = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, created.json().id),
      headers: t.owner.headers,
      payload: { version: 1, starts_at: msk(DAY, '12:00'), ends_at: msk(DAY, '13:00') },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json().total_price).toBe(90_000);
    expect(moved.json().price_breakdown.promo).toMatchObject({ code: 'P10', percent: 10, amount: 10_000 });

    const del = await ctx.app.inject({
      method: 'DELETE',
      url: apiPaths.promoCode(t.business.id, promo.json().id),
      headers: t.owner.headers,
    });
    expect(del.statusCode).toBe(204);
    const movedAgain = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, created.json().id),
      headers: t.owner.headers,
      payload: { version: 2, starts_at: msk(DAY, '14:00'), ends_at: msk(DAY, '16:00') },
    });
    expect(movedAgain.statusCode, movedAgain.body).toBe(200);
    // 2h × 1000 ₽ − 10%
    expect(movedAgain.json().total_price).toBe(180_000);
    expect(movedAgain.json().price_breakdown.promo).toMatchObject({ code: 'P10', percent: 10 });
  });

  it('a fixed-amount promo keeps its granted amount', async () => {
    const t = await setupBusiness(ctx);
    await ctx.app.inject({
      method: 'POST',
      url: apiPaths.promoCodes(t.business.id),
      headers: t.owner.headers,
      payload: { code: 'MINUS300', amount: 30_000 },
    });
    const created = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '10:00', '11:00', { promo_code: 'MINUS300' }),
    );
    expect(created.json().total_price).toBe(70_000);
    await ctx.db.updateTable('promo_codes').set({ amount: 90_000 }).where('code', '=', 'MINUS300').execute();
    const moved = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, created.json().id),
      headers: t.owner.headers,
      payload: { version: 1, starts_at: msk(DAY, '15:00'), ends_at: msk(DAY, '17:00') },
    });
    expect(moved.json().total_price).toBe(170_000);
  });
});

describe('promo codes cannot be enumerated through client bookings', () => {
  it('quotes and client bookings with a promo share one per-address budget', async () => {
    const t = await setupBusiness(ctx);
    const client = await createUser(ctx.db, { name: 'Клиент' });
    const client2 = await createUser(ctx.db, { name: 'Клиент 2' });
    await keepSessionsAlive(ctx.db);
    const quote = (code: string) =>
      ctx.app.inject({
        method: 'POST',
        url: apiPaths.publicQuote(t.business.slug),
        payload: {
          hall_id: t.hall.id,
          starts_at: msk(DAY, '10:00'),
          ends_at: msk(DAY, '11:00'),
          promo_code: code,
        },
      });
    for (let i = 0; i < PROMO_TRIES_PER_MINUTE - 1; i += 1)
      expect((await quote(`G${i}`)).statusCode).toBe(200);
    const book = (u: { headers: { authorization: string } }, code: string, from: string, to: string) =>
      ctx.app.inject({
        method: 'POST',
        url: apiPaths.publicBookings(t.business.slug),
        headers: u.headers,
        payload: { hall_id: t.hall.id, starts_at: msk(DAY, from), ends_at: msk(DAY, to), promo_code: code },
      });
    // The last try of the budget, spent on a booking…
    const last = await book(client, 'GUESS1', '10:00', '11:00');
    expect(last.statusCode).toBe(422);
    expect(last.json().error.code).toBe('PROMO_INVALID');
    // …then every promo try from this address is refused, whatever the session or route.
    for (const r of [
      await book(client, 'GUESS2', '10:00', '11:00'),
      await book(client2, 'GUESS3', '12:00', '13:00'),
      await quote('GUESS4'),
    ]) {
      expect(r.statusCode).toBe(429);
      expect(r.json().error.code).toBe('RATE_LIMITED');
    }
    // Bookings without a promo are not affected.
    expect((await book(client2, '', '12:00', '13:00')).statusCode).toBe(201);
    expect(await ctx.db.selectFrom('rate_limits').select('key').execute()).not.toContainEqual({
      key: expect.stringContaining('GUESS'),
    });
  });
});

describe('sign-ups per address', () => {
  const otp = (phone: string) =>
    ctx.app.inject({ method: 'POST', url: apiPaths.otpRequest, payload: { phone } });
  const verify = (phone: string) =>
    ctx.app.inject({ method: 'POST', url: apiPaths.otpVerify, payload: { phone, code: '0000' } });

  it('new accounts from one address are capped; existing users still log in; the code stays usable', async () => {
    ctx.clock.current = null;
    await ctx.db.deleteFrom('otp_challenges').execute();
    const phones = ['+79993000010', '+79993000011', '+79993000012', '+79993000013'];
    for (const p of phones.slice(0, 3)) {
      expect((await otp(p)).statusCode).toBe(200);
      expect((await verify(p)).statusCode).toBe(200);
    }
    expect((await otp(phones[3]!)).statusCode).toBe(200);
    const fourth = await verify(phones[3]!);
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json().error.code).toBe('RATE_LIMITED');
    expect(
      await ctx.db.selectFrom('users').select('id').where('phone', '=', phones[3]!).executeTakeFirst(),
    ).toBeUndefined();
    // An existing account is not a sign-up.
    expect((await otp(phones[0]!)).statusCode).toBe(200);
    expect((await verify(phones[0]!)).statusCode).toBe(200);
  });

  it('OTP requests from one address across many phones are capped', async () => {
    ctx.clock.current = null;
    await ctx.db.deleteFrom('otp_challenges').execute();
    const codes: number[] = [];
    for (let i = 0; i < 10; i += 1)
      codes.push((await otp(`+7999301${String(i).padStart(4, '0')}`)).statusCode);
    expect(codes.slice(0, 8).every((c) => c === 200)).toBe(true);
    expect(codes.slice(8)).toEqual([429, 429]);
  });
});

describe('hall changes vs. existing bookings', () => {
  it('a step change does not block extending a booking whose start is now off-grid', async () => {
    const t = await setupBusiness(ctx);
    const b = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '19:30', '20:30'),
    );
    expect(b.statusCode).toBe(201);
    const step = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.hall(t.business.id, t.hall.id),
      headers: t.owner.headers,
      payload: { slot_step_min: 60 },
    });
    expect(step.statusCode, step.body).toBe(200);
    const extend = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, b.json().id),
      headers: t.owner.headers,
      payload: { version: 1, ends_at: msk(DAY, '21:30') },
    });
    expect(extend.statusCode, extend.body).toBe(200);
    // Moving the start still has to land on the (new) grid.
    const offGrid = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, b.json().id),
      headers: t.owner.headers,
      payload: { version: 2, starts_at: msk(DAY, '18:30') },
    });
    expect(offGrid.statusCode).toBe(422);
  });

  it('changing working hours / min duration reports the future bookings that no longer fit', async () => {
    const t = await setupBusiness(ctx);
    const evening = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '20:00', '22:00'),
    );
    const morning = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '10:00', '11:00'),
    );
    expect([evening.statusCode, morning.statusCode]).toEqual([201, 201]);
    const hours = await ctx.app.inject({
      method: 'PUT',
      url: apiPaths.hallWorkingHours(t.business.id, t.hall.id),
      headers: t.owner.headers,
      payload: {
        intervals: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
          weekday,
          opens_at: '09:00',
          closes_at: '18:00',
        })),
      },
    });
    expect(hours.statusCode, hours.body).toBe(200);
    expect(hours.json().affected_bookings).toEqual([
      expect.objectContaining({ id: evening.json().id, code: 'OUTSIDE_WORKING_HOURS', client_name: 'Анна' }),
    ]);
    const minDur = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.hall(t.business.id, t.hall.id),
      headers: t.owner.headers,
      payload: { min_duration_min: 90 },
    });
    expect(minDur.statusCode).toBe(200);
    expect(minDur.json().affected_bookings.map((x: { id: string; code: string }) => [x.id, x.code])).toEqual([
      [morning.json().id, 'INVALID_DURATION'],
      [evening.json().id, 'OUTSIDE_WORKING_HOURS'],
    ]);
    // Nothing was changed automatically.
    const still = await ctx.db
      .selectFrom('bookings')
      .select('status')
      .where('hall_id', '=', t.hall.id)
      .execute();
    expect(still.every((r) => r.status === 'confirmed')).toBe(true);
  });
});
