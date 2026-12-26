/**
 * Booking / business regressions of review round 3: a move to another hall must fit that hall's slot grid, a
 * timezone change never silently shifts future bookings, a fixed promo keeps its face value through a move, renamed
 * slugs stay reserved, hall-setting changes and booking creation serialize per hall, and the per-phone OTP budget.
 */
import type {
  KyselyPlugin,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import type { Db } from '../src/db/index';
import { withTx } from '../src/lib/tx';
import {
  OTP_MAX_FAILURES_PER_PHONE,
  OTP_PHONE_FAILURE_WINDOW_MS,
  requestOtp,
  verifyOtp,
} from '../src/modules/auth/otp';
import { createBooking } from '../src/modules/bookings/service';
import {
  adminCreate,
  bookingBody,
  DAY,
  keepSessionsAlive,
  msk,
  NOW,
  setupBusiness,
} from './bookings-fixtures';
import { createHall, createUser, type TestContext, createTestContext } from './helpers';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});
beforeEach(async () => {
  ctx.clock.current = NOW;
  await ctx.db.deleteFrom('rate_limits').execute();
});

/** Pauses the first query whose SQL matches `pattern` right after it returned, until `release()`. */
function gateAfter(pattern: RegExp) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const atGate = new Promise<void>((r) => (reached = r));
  const ids = new Set<unknown>();
  let fired = false;
  const plugin: KyselyPlugin = {
    transformQuery(a: PluginTransformQueryArgs): RootOperationNode {
      if (!fired && pattern.test(JSON.stringify(a.node))) {
        fired = true;
        ids.add(a.queryId);
      }
      return a.node;
    },
    async transformResult(a: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
      if (ids.has(a.queryId)) {
        reached();
        await gate;
      }
      return a.result;
    },
  };
  return { plugin, atGate, release };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('moving a booking to another hall', () => {
  it('the target hall slot grid applies even when the start does not change', async () => {
    const t = await setupBusiness(ctx); // hall A: 09:00–23:00, step 30
    const hallB = await createHall(ctx.db, t.business, t.location, {
      name: 'B',
      slot_step_min: 60,
      hours: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: '09:30', closes_at: '23:00' })),
    });
    const direct = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(hallB.id, DAY, '10:00', '11:00'),
    );
    expect(direct.statusCode).toBe(422);
    const inA = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '10:00', '11:00'),
    );
    expect(inA.statusCode, inA.body).toBe(201);
    const moved = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, inA.json().id),
      headers: t.owner.headers,
      payload: { version: 1, hall_id: hallB.id },
    });
    expect(moved.statusCode, moved.body).toBe(422);
    expect(moved.json().error).toMatchObject({ code: 'INVALID_DURATION', details: { slot_step_min: 60 } });
    // On the grid of B it moves fine.
    const onGrid = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, inA.json().id),
      headers: t.owner.headers,
      payload: { version: 1, hall_id: hallB.id, starts_at: msk(DAY, '10:30'), ends_at: msk(DAY, '11:30') },
    });
    expect(onGrid.statusCode, onGrid.body).toBe(200);
  });

  it('the same hall still keeps an off-grid start when only the end changes', async () => {
    const t = await setupBusiness(ctx);
    const b = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '10:30', '11:30'),
    );
    await ctx.db.updateTable('halls').set({ slot_step_min: 60 }).where('id', '=', t.hall.id).execute();
    const extended = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, b.json().id),
      headers: t.owner.headers,
      payload: { version: 1, ends_at: msk(DAY, '12:30') },
    });
    expect(extended.statusCode, extended.body).toBe(200);
  });
});

describe('changing the business timezone', () => {
  it('is refused while future bookings exist (409 with the list), applied with confirmation (stranded reported)', async () => {
    const t = await setupBusiness(ctx);
    const b = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '20:00', '22:00'),
    );
    expect(b.statusCode).toBe(201);
    const refused = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.business(t.business.id),
      headers: t.owner.headers,
      payload: { timezone: 'Asia/Vladivostok' },
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error).toMatchObject({
      code: 'TIMEZONE_HAS_BOOKINGS',
      details: {
        total: 1,
        stranded: 1,
        affected_bookings: [{ id: b.json().id, code: 'OUTSIDE_WORKING_HOURS' }],
      },
    });
    const unchanged = await ctx.db
      .selectFrom('businesses')
      .select('timezone')
      .where('id', '=', t.business.id)
      .executeTakeFirstOrThrow();
    expect(unchanged.timezone).toBe('Europe/Moscow');

    // Sending the current timezone along with other settings is not a change.
    const same = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.business(t.business.id),
      headers: t.owner.headers,
      payload: { timezone: 'Europe/Moscow', name: 'Новое имя' },
    });
    expect(same.statusCode, same.body).toBe(200);

    const confirmed = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.business(t.business.id),
      headers: t.owner.headers,
      payload: { timezone: 'Asia/Vladivostok', confirm_timezone_change: true },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json()).toMatchObject({
      timezone: 'Asia/Vladivostok',
      affected_bookings: [{ id: b.json().id, code: 'OUTSIDE_WORKING_HOURS' }],
    });
    expect(confirmed.json()).not.toHaveProperty('confirm_timezone_change');
  });

  it('a booking that still fits is listed as LOCAL_TIME_SHIFT; no future bookings → applied directly', async () => {
    const t = await setupBusiness(ctx);
    const b = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '12:00', '13:00'),
    );
    const refused = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.business(t.business.id),
      headers: t.owner.headers,
      payload: { timezone: 'Europe/Samara' }, // +1 h: 13:00–14:00 local, still inside 09–23
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details).toMatchObject({
      stranded: 0,
      affected_bookings: [{ id: b.json().id, code: 'LOCAL_TIME_SHIFT' }],
    });
    await ctx.app.inject({
      method: 'POST',
      url: apiPaths.bookingCancel(t.business.id, b.json().id),
      headers: t.owner.headers,
      payload: { version: 1 },
    });
    const free = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.business(t.business.id),
      headers: t.owner.headers,
      payload: { timezone: 'Europe/Samara' },
    });
    expect(free.statusCode, free.body).toBe(200);
    expect(free.json().timezone).toBe('Europe/Samara');
    expect(free.json().affected_bookings).toEqual([]);
  });
});

describe('fixed-amount promo through a move', () => {
  it('re-applies the code face value, not the amount capped by the cheaper original slot', async () => {
    const t = await setupBusiness(ctx);
    await ctx.db
      .updateTable('halls')
      .set({ base_price_per_hour: 30_000 })
      .where('id', '=', t.hall.id)
      .execute();
    const promo = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.promoCodes(t.business.id),
      headers: t.owner.headers,
      payload: { code: 'MINUS500', amount: 50_000 },
    });
    expect(promo.statusCode, promo.body).toBe(201);
    const created = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '10:00', '11:00', { promo_code: 'MINUS500' }),
    );
    expect(created.json()).toMatchObject({ total_price: 0 });
    expect(created.json().price_breakdown.promo).toMatchObject({ amount: 30_000, face_amount: 50_000 });
    const extended = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, created.json().id),
      headers: t.owner.headers,
      payload: { version: 1, ends_at: msk(DAY, '13:00') },
    });
    expect(extended.statusCode, extended.body).toBe(200);
    // 3 h × 300 ₽ − 500 ₽ = 400 ₽ — the same as a fresh booking of that slot with the code.
    expect(extended.json().total_price).toBe(40_000);
    expect(extended.json().price_breakdown.promo).toMatchObject({ amount: 50_000, face_amount: 50_000 });
  });

  it('breakdowns stored before face_amount existed fall back to the applied amount', async () => {
    const t = await setupBusiness(ctx);
    await ctx.app.inject({
      method: 'POST',
      url: apiPaths.promoCodes(t.business.id),
      headers: t.owner.headers,
      payload: { code: 'OLD300', amount: 30_000 },
    });
    const created = await adminCreate(
      ctx,
      t.owner.headers,
      t.business.id,
      bookingBody(t.hall.id, DAY, '10:00', '11:00', { promo_code: 'OLD300' }),
    );
    const row = await ctx.db
      .selectFrom('bookings')
      .select('price_breakdown')
      .where('id', '=', created.json().id)
      .executeTakeFirstOrThrow();
    const { face_amount: _drop, ...legacyPromo } = row.price_breakdown.promo!;
    await ctx.db
      .updateTable('bookings')
      .set({ price_breakdown: JSON.stringify({ ...row.price_breakdown, promo: legacyPromo }) as never })
      .where('id', '=', created.json().id)
      .execute();
    const moved = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(t.business.id, created.json().id),
      headers: t.owner.headers,
      payload: { version: 1, ends_at: msk(DAY, '12:00') },
    });
    expect(moved.json().total_price).toBe(170_000);
  });
});

describe('renamed slugs stay with their business', () => {
  it('another tenant cannot claim the old slug; old public links still resolve to the business', async () => {
    const a = await setupBusiness(ctx);
    const old = a.business.slug;
    const renamed = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.business(a.business.id),
      headers: a.owner.headers,
      payload: { slug: `${old}-new` },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);

    const other = await createUser(ctx.db);
    await keepSessionsAlive(ctx.db);
    const claim = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.businesses,
      headers: other.headers,
      payload: { name: 'Чужой', slug: old },
    });
    expect(claim.statusCode, claim.body).toBe(409);
    expect(claim.json().error.code).toBe('SLUG_TAKEN');
    const b = await setupBusiness(ctx);
    const renameInto = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.business(b.business.id),
      headers: b.owner.headers,
      payload: { slug: old },
    });
    expect(renameInto.statusCode).toBe(409);
    const check = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.slugCheck}?slug=${old}`,
      headers: other.headers,
    });
    expect(check.json()).toMatchObject({ available: false });

    const viaOld = await ctx.app.inject({ method: 'GET', url: apiPaths.publicBusiness(old) });
    expect(viaOld.statusCode).toBe(200);
    expect(viaOld.json()).toMatchObject({ id: a.business.id, slug: `${old}-new` });
    const availability = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.publicAvailability(old)}?date=${DAY}`,
    });
    expect(availability.statusCode).toBe(200);

    // The owner can take its own old slug back.
    const back = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.business(a.business.id),
      headers: a.owner.headers,
      payload: { slug: old },
    });
    expect(back.statusCode, back.body).toBe(200);
    expect(
      (await ctx.app.inject({ method: 'GET', url: apiPaths.publicBusiness(`${old}-new`) })).json(),
    ).toMatchObject({ id: a.business.id });
  });

  it('a generated slug skips reserved ones', async () => {
    const owner = await createUser(ctx.db);
    await keepSessionsAlive(ctx.db);
    const first = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.businesses,
      headers: owner.headers,
      payload: { name: 'Reserved Slug Studio' },
    });
    expect(first.json().slug).toBe('reserved-slug-studio');
    await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.business(first.json().id),
      headers: owner.headers,
      payload: { slug: 'reserved-slug-studio-renamed' },
    });
    const second = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.businesses,
      headers: owner.headers,
      payload: { name: 'Reserved Slug Studio' },
    });
    expect(second.statusCode, second.body).toBe(201);
    expect(second.json().slug).toBe('reserved-slug-studio-2');
  });
});

describe('hall settings vs. a booking being created at the same moment', () => {
  it('a working-hours change waits for the booking and reports it (never commits a booking it did not judge)', async () => {
    const t = await setupBusiness(ctx);
    const { plugin, atGate, release } = gateAfter(/"hall_working_hours"/);
    const gated = ctx.db.withPlugin(plugin) as Db;
    const creating = withTx(gated, (trx) =>
      createBooking(trx, {
        business: t.business,
        hallId: t.hall.id,
        start: new Date(msk(DAY, '20:00')),
        end: new Date(msk(DAY, '21:00')),
        clientName: 'Анна',
        clientPhone: '+79990001122',
        source: 'admin',
        now: NOW,
      }),
    );
    await atGate; // the booking has read the 09–23 hours and is not committed yet
    const put = ctx.app.inject({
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
    await sleep(300);
    release();
    const booking = await creating;
    const res = await put;
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().affected_bookings.map((b: { id: string }) => b.id)).toContain(booking.id);
  });
});

describe('OTP: per-phone wrong-code budget across addresses', () => {
  it('a distributed guesser is stopped after the budget, even with the right code; the window frees it', async () => {
    const phone = '+79995550001';
    const now = new Date('2030-03-01T10:00:00Z');
    let ip = 0;
    const at = (sec: number) => new Date(now.getTime() + sec * 1000);
    // Each address requests a fresh code and guesses once — every per-(phone, IP) cap stays far away.
    for (let i = 0; i < OTP_MAX_FAILURES_PER_PHONE; i += 1) {
      ip += 1;
      await requestOtp(ctx.db, phone, '0000', at(i), `10.0.${ip}.1`);
      await expect(
        verifyOtp(ctx.db, { phone, code: '9999', now: at(i), sessionTtlDays: 30, ip: `10.0.${ip}.1` }),
      ).rejects.toMatchObject({ code: 'OTP_INVALID' });
    }
    await requestOtp(ctx.db, phone, '0000', at(100), '10.9.9.9');
    const locked: { phone: string; failures: number }[] = [];
    await expect(
      verifyOtp(ctx.db, {
        phone,
        code: '0000',
        now: at(100),
        sessionTtlDays: 30,
        ip: '10.9.9.9',
        onPhoneLocked: (x) => locked.push(x),
      }),
    ).rejects.toMatchObject({ statusCode: 429, code: 'RATE_LIMITED' });
    expect(locked).toEqual([{ phone, failures: OTP_MAX_FAILURES_PER_PHONE }]);

    const later = new Date(now.getTime() + OTP_PHONE_FAILURE_WINDOW_MS + 1000);
    await requestOtp(ctx.db, phone, '0000', later, '10.9.9.9');
    const ok = await verifyOtp(ctx.db, {
      phone,
      code: '0000',
      now: later,
      sessionTtlDays: 30,
      ip: '10.9.9.9',
    });
    expect(ok.user.phone).toBe(phone);
  });
});
