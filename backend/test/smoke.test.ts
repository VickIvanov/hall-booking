import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { apiPaths, OtpRequestBody } from '@hb/shared';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { createBusiness, createHall, createTestContext, createUser, type TestContext } from './helpers';
import { emitEvent } from '../src/modules/bookings/events';
import { withTx } from '../src/lib/tx';
import { toBookingSnapshot } from '../src/modules/bookings/mappers';
import { createWorker } from '../src/worker';
import pino from 'pino';
import Fastify from 'fastify';
import { authPlugin } from '../src/lib/auth';
import { businessGuardPlugin, getBusiness, loadMemberBusiness } from '../src/lib/business-guard';
import { registerErrorHandler } from '../src/lib/error-handler';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});

const booking = (b: { id: string }, h: { id: string }, starts: string, ends: string) => ({
  business_id: b.id,
  hall_id: h.id,
  client_name: 'Клиент',
  client_phone: '+79990000000',
  starts_at: starts,
  ends_at: ends,
  total_price: 100000,
  price_breakdown: JSON.stringify({
    currency: 'RUB',
    lines: [],
    subtotal: 0,
    duration_discount: null,
    promo: null,
    total: 0,
  }),
  source: 'admin' as const,
});

describe('backend smoke', () => {
  it('health check hits the database', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: apiPaths.health });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, change_feed_lag_sec: expect.any(Number) });
  });

  it('unknown route → uniform 404', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('serves OpenAPI docs', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/docs/json' });
    expect(res.statusCode).toBe(200);
    expect(res.json().openapi).toMatch(/^3\./);
  });

  it('session bearer resolves request.user; business guard 404s for non-members', async () => {
    const owner = await createUser(ctx.db);
    const stranger = await createUser(ctx.db);
    const { business } = await createBusiness(ctx.db, owner.user.id);

    // Mini app with the real plugins + a throwaway guarded route.
    const mini = Fastify();
    mini.decorate('db', ctx.db);
    mini.decorate('config', ctx.config);
    mini.decorate('clock', { now: () => new Date() });
    registerErrorHandler(mini);
    await mini.register(authPlugin);
    await mini.register(businessGuardPlugin);
    mini.get('/b/:bid', { preHandler: mini.requireBusiness }, async (req) => ({
      id: getBusiness(req).id,
      role: req.memberRole,
      user: req.user?.id,
    }));
    await mini.ready();
    const ok = await mini.inject({ method: 'GET', url: `/b/${business.id}`, headers: owner.headers });
    expect(ok.json()).toEqual({ id: business.id, role: 'owner', user: owner.user.id });
    const foreign = await mini.inject({ method: 'GET', url: `/b/${business.id}`, headers: stranger.headers });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe('NOT_FOUND');
    const anon = await mini.inject({ method: 'GET', url: `/b/${business.id}` });
    expect(anon.statusCode).toBe(401);
    expect(anon.json().error.code).toBe('UNAUTHORIZED');
    const badToken = await mini.inject({
      method: 'GET',
      url: `/b/${business.id}`,
      headers: { authorization: 'Bearer nope' },
    });
    expect(badToken.statusCode).toBe(401);
    await mini.close();

    await expect(loadMemberBusiness(ctx.db, owner.user.id, business.id)).resolves.toMatchObject({
      role: 'owner',
    });
    await expect(loadMemberBusiness(ctx.db, stranger.user.id, business.id)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(loadMemberBusiness(ctx.db, owner.user.id, 'not-a-uuid')).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('zod validation errors use the uniform format', async () => {
    const mini = Fastify().withTypeProvider<ZodTypeProvider>();
    mini.setValidatorCompiler(validatorCompiler);
    mini.setSerializerCompiler(serializerCompiler);
    registerErrorHandler(mini);
    mini.post('/v', { schema: { body: OtpRequestBody } }, async (req) => ({ phone: req.body.phone }));
    await mini.ready();
    const bad = await mini.inject({ method: 'POST', url: '/v', payload: { phone: 'abc' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(bad.json().error.details)).toBe(true);
    const good = await mini.inject({ method: 'POST', url: '/v', payload: { phone: '8 999 111 22 33' } });
    expect(good.json()).toEqual({ phone: '+79991112233' });
    await mini.close();
  });

  it('DB forbids overlapping live bookings, allows after cancel', async () => {
    const owner = await createUser(ctx.db);
    const { business, location } = await createBusiness(ctx.db, owner.user.id);
    const hall = await createHall(ctx.db, business, location);
    await ctx.db
      .insertInto('bookings')
      .values(booking(business, hall, '2030-01-01T10:00:00Z', '2030-01-01T11:00:00Z'))
      .execute();
    await expect(
      ctx.db
        .insertInto('bookings')
        .values(booking(business, hall, '2030-01-01T10:30:00Z', '2030-01-01T11:30:00Z'))
        .execute(),
    ).rejects.toMatchObject({ code: '23P01', constraint: 'bookings_no_overlap' });
    // touching intervals are fine ([) semantics)
    await ctx.db
      .insertInto('bookings')
      .values(booking(business, hall, '2030-01-01T11:00:00Z', '2030-01-01T12:00:00Z'))
      .execute();
    await ctx.db
      .updateTable('bookings')
      .set({ status: 'cancelled', cancelled_at: new Date(), cancelled_by: 'admin' })
      .where('hall_id', '=', hall.id)
      .where('starts_at', '=', new Date('2030-01-01T10:00:00Z'))
      .execute();
    await ctx.db
      .insertInto('bookings')
      .values(booking(business, hall, '2030-01-01T10:00:00Z', '2030-01-01T11:00:00Z'))
      .execute();
  });

  it('emitEvent writes an outbox row inside the transaction', async () => {
    const owner = await createUser(ctx.db);
    const { business, location } = await createBusiness(ctx.db, owner.user.id);
    const hall = await createHall(ctx.db, business, location);
    const eventId = await withTx(ctx.db, async (trx) => {
      const row = await trx
        .insertInto('bookings')
        .values(booking(business, hall, '2030-02-01T10:00:00Z', '2030-02-01T11:00:00Z'))
        .returningAll()
        .executeTakeFirstOrThrow();
      return emitEvent(trx, business.id, 'booking.created', { booking: toBookingSnapshot(row) }, 'admin');
    });
    const ev = await ctx.db
      .selectFrom('outbox_events')
      .selectAll()
      .where('id', '=', eventId)
      .executeTakeFirstOrThrow();
    expect(ev.type).toBe('booking.created');
    expect(typeof ev.seq).toBe('number');
    const count = await ctx.db
      .selectFrom('outbox_events')
      .select(sql<number>`count(*)`.as('n'))
      .executeTakeFirstOrThrow();
    expect(count.n).toBeGreaterThan(0);
  });

  it('worker ticks (outbox events without endpoints are just marked dispatched)', async () => {
    const worker = createWorker({ db: ctx.db, config: ctx.config, logger: pino({ level: 'silent' }) });
    await expect(worker.tick()).resolves.toMatchObject({ delivered: 0, failed: 0, dead: 0 });
    await expect(worker.tick()).resolves.toEqual({
      dispatched: 0,
      delivered: 0,
      failed: 0,
      dead: 0,
      lost: 0,
    });
  });
});
