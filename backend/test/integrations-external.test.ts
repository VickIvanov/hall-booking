import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { apiPaths, BookingDto } from '@hb/shared';
import { canonicalJson } from '../src/modules/integrations/idempotency';
import { createTestContext, type TestContext } from './helpers';
import { makeBooking, nextSlot, setupIntegration } from './integrations-fixtures';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});

async function withKey() {
  const s = await setupIntegration(ctx);
  const res = await ctx.app.inject({
    method: 'POST',
    url: apiPaths.apiKeys(s.business.id),
    headers: s.owner.headers,
    payload: { name: 'CRM' },
  });
  expect(res.statusCode).toBe(201);
  const key = res.json().key as string;
  return { ...s, key, keyId: res.json().api_key.id as string, h: { 'x-api-key': key } };
}

let k = 0;
const idemKey = () => `idem-${process.pid}-${++k}`;

describe('canonicalJson', () => {
  it('is independent of key order and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(
      canonicalJson({ a: { d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: '1' }));
  });
});

describe('API keys', () => {
  it('key is shown once, stored hashed; revoked key → 401', async () => {
    const s = await withKey();
    expect(s.key).toMatch(/^hbk_/);
    const row = await ctx.db
      .selectFrom('api_keys')
      .selectAll()
      .where('id', '=', s.keyId)
      .executeTakeFirstOrThrow();
    expect(row.key_hash).not.toContain(s.key);
    expect(row.key_prefix).toBe(s.key.slice(0, 8));

    const list = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.apiKeys(s.business.id),
      headers: s.owner.headers,
    });
    expect(list.json().items[0]).toMatchObject({
      id: s.keyId,
      key_prefix: s.key.slice(0, 8),
      revoked_at: null,
    });
    expect(JSON.stringify(list.json())).not.toContain(s.key);

    const ok = await ctx.app.inject({ method: 'GET', url: apiPaths.externalBookings, headers: s.h });
    expect(ok.statusCode).toBe(200);
    const used = await ctx.db
      .selectFrom('api_keys')
      .select('last_used_at')
      .where('id', '=', s.keyId)
      .executeTakeFirstOrThrow();
    expect(used.last_used_at).not.toBeNull();

    const revoke = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.apiKeyRevoke(s.business.id, s.keyId),
      headers: s.owner.headers,
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json().revoked_at).not.toBeNull();
    const denied = await ctx.app.inject({ method: 'GET', url: apiPaths.externalBookings, headers: s.h });
    expect(denied.statusCode).toBe(401);
    expect(denied.json().error.code).toBe('UNAUTHORIZED');

    expect((await ctx.app.inject({ method: 'GET', url: apiPaths.externalBookings })).statusCode).toBe(401);
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: apiPaths.externalBookings,
          headers: { 'x-api-key': 'hbk_nope' },
        })
      ).statusCode,
    ).toBe(401);

    // Another business cannot revoke it / see it.
    const other = await setupIntegration(ctx);
    const foreign = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.apiKeyRevoke(other.business.id, s.keyId),
      headers: other.owner.headers,
    });
    expect(foreign.statusCode).toBe(404);
  });
});

describe('external REST API', () => {
  it('lists and gets bookings of the key business only', async () => {
    const s = await withKey();
    const mine = await makeBooking(ctx.db, s.business, s.hall.id);
    const other = await withKey();
    const foreign = await makeBooking(ctx.db, other.business, other.hall.id);

    const list = await ctx.app.inject({ method: 'GET', url: apiPaths.externalBookings, headers: s.h });
    expect(list.statusCode).toBe(200);
    const ids = list.json().items.map((b: { id: string }) => b.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(foreign.id);
    expect(BookingDto.parse(list.json().items[0])).toBeTruthy();

    const filtered = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.externalBookings,
      query: { from: mine.starts_at.toISOString(), to: mine.ends_at.toISOString(), status: 'confirmed' },
      headers: s.h,
    });
    expect(filtered.json().items.map((b: { id: string }) => b.id)).toEqual([mine.id]);

    const one = await ctx.app.inject({ method: 'GET', url: apiPaths.externalBooking(mine.id), headers: s.h });
    expect(one.statusCode).toBe(200);
    expect(one.headers.etag).toBe('"1"');
    const cross = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.externalBooking(foreign.id),
      headers: s.h,
    });
    expect(cross.statusCode).toBe(404);
    const crossPatch = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(foreign.id),
      headers: s.h,
      payload: { version: 1, status: 'cancelled' },
    });
    expect(crossPatch.statusCode).toBe(404);
  });

  it('PATCH with Idempotency-Key: replay returns stored response with no second effect', async () => {
    const s = await withKey();
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const key = idemKey();
    const req = {
      method: 'PATCH' as const,
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'idempotency-key': key },
      payload: { payment_status: 'paid', comment: 'оплачено в CRM' },
    };
    const first = await ctx.app.inject(req);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ payment_status: 'paid', comment: 'оплачено в CRM' });
    const versionAfter = first.json().version as number;

    const replay = await ctx.app.inject(req);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json()).toEqual(first.json());
    const row = await ctx.db
      .selectFrom('bookings')
      .selectAll()
      .where('id', '=', b.id)
      .executeTakeFirstOrThrow();
    expect(row.version).toBe(versionAfter);

    // Key order in the body does not matter.
    const reordered = await ctx.app.inject({
      ...req,
      payload: { comment: 'оплачено в CRM', payment_status: 'paid' },
    });
    expect(reordered.statusCode).toBe(200);
    expect(reordered.headers['idempotent-replayed']).toBe('true');

    const different = await ctx.app.inject({ ...req, payload: { payment_status: 'refunded' } });
    expect(different.statusCode).toBe(422);
    expect(different.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Same key on another booking path is also a different request.
    const b2 = await makeBooking(ctx.db, s.business, s.hall.id);
    const otherPath = await ctx.app.inject({ ...req, url: apiPaths.externalBooking(b2.id) });
    expect(otherPath.statusCode).toBe(422);

    // Events: exactly the ones from the first request, source=external.
    const evs = await ctx.db
      .selectFrom('outbox_events')
      .select(['type', 'source'])
      .where('aggregate_id', '=', b.id)
      .orderBy('seq')
      .execute();
    expect(evs[0]).toEqual({ type: 'booking.created', source: 'admin' });
    expect(evs.slice(1).every((e) => e.source === 'external')).toBe(true);
    expect(evs.length).toBeGreaterThanOrEqual(2);
    const evCountAfterReplays = evs.length;
    await ctx.app.inject(req);
    const evs2 = await ctx.db
      .selectFrom('outbox_events')
      .select('id')
      .where('aggregate_id', '=', b.id)
      .execute();
    expect(evs2.length).toBe(evCountAfterReplays);
  });

  it('keys are scoped per API key', async () => {
    const s = await withKey();
    const second = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.apiKeys(s.business.id),
      headers: s.owner.headers,
      payload: { name: 'second' },
    });
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const key = idemKey();
    const r1 = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'idempotency-key': key },
      payload: { comment: 'a' },
    });
    const r2 = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: { 'x-api-key': second.json().key, 'idempotency-key': key },
      payload: { comment: 'b' },
    });
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r2.json().comment).toBe('b');
  });

  it('error responses are stored and replayed too (4xx), and in-flight keys → 409', async () => {
    const s = await withKey();
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const key = idemKey();
    const req = {
      method: 'PATCH' as const,
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'idempotency-key': key },
      payload: { version: 99, comment: 'x' },
    };
    const first = await ctx.app.inject(req);
    expect(first.statusCode).toBe(409);
    expect(first.json().error.code).toBe('VERSION_CONFLICT');
    const replay = await ctx.app.inject(req);
    expect(replay.statusCode).toBe(409);
    expect(replay.json()).toEqual(first.json());
    expect(replay.headers['idempotent-replayed']).toBe('true');

    // Simulate a request still in flight with the same key.
    const inflight = idemKey();
    await ctx.db
      .insertInto('idempotency_keys')
      .values({
        business_id: s.business.id,
        api_key_id: s.keyId,
        key: inflight,
        method: 'PATCH',
        path: apiPaths.externalBooking(b.id),
        request_hash: 'whatever',
        created_at: new Date(),
      })
      .execute();
    const busy = await ctx.app.inject({ ...req, headers: { ...s.h, 'idempotency-key': inflight } });
    // Different hash → reused takes precedence over in-progress.
    expect(busy.statusCode).toBe(422);
    await ctx.db
      .updateTable('idempotency_keys')
      .set({
        request_hash: (
          await ctx.db
            .selectFrom('idempotency_keys')
            .select('request_hash')
            .where('key', '=', key)
            .executeTakeFirstOrThrow()
        ).request_hash,
      })
      .where('key', '=', inflight)
      .execute();
    const busy2 = await ctx.app.inject({ ...req, headers: { ...s.h, 'idempotency-key': inflight } });
    expect(busy2.statusCode).toBe(409);
    expect(busy2.json().error.code).toBe('IDEMPOTENCY_IN_PROGRESS');

    // An abandoned in-flight claim (crashed process) is taken over after a minute.
    await sql`UPDATE idempotency_keys SET created_at = now() - interval '2 minutes' WHERE key = ${inflight}`.execute(
      ctx.db,
    );
    const takeover = await ctx.app.inject({
      ...req,
      headers: { ...s.h, 'idempotency-key': inflight },
      payload: { comment: 'x' },
    });
    expect(takeover.statusCode).toBe(200);
  });

  it('expired keys (24h) are not replayed', async () => {
    const s = await withKey();
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const key = idemKey();
    const req = {
      method: 'PATCH' as const,
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'idempotency-key': key },
      payload: { comment: 'first' },
    };
    await ctx.app.inject(req);
    await ctx.db
      .updateTable('idempotency_keys')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('key', '=', key)
      .execute();
    const fresh = await ctx.app.inject({ ...req, payload: { comment: 'second' } });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json().comment).toBe('second');
  });

  it('POST create with Idempotency-Key creates exactly one booking (also under concurrency)', async () => {
    const s = await withKey();
    const { start, end } = nextSlot();
    const key = idemKey();
    const req = {
      method: 'POST' as const,
      url: apiPaths.externalBookings,
      headers: { ...s.h, 'idempotency-key': key },
      payload: {
        hall_id: s.hall.id,
        starts_at: start.toISOString(),
        ends_at: end.toISOString(),
        client_name: 'Из CRM',
        client_phone: '+79995554433',
        external_ref: `crm-deal-${k}`,
      },
    };
    const results = await Promise.all([ctx.app.inject(req), ctx.app.inject(req), ctx.app.inject(req)]);
    const statuses = results.map((r) => r.statusCode).sort();
    // One wins (201); the others either replay it (201) or see it still in flight (409).
    expect(statuses.filter((x) => x === 201).length).toBeGreaterThanOrEqual(1);
    expect(statuses.every((x) => x === 201 || x === 409)).toBe(true);
    const replay = await ctx.app.inject(req);
    expect(replay.statusCode).toBe(201);
    const created = results.find((r) => r.statusCode === 201)!.json();
    expect(replay.json().id).toBe(created.id);
    expect(created).toMatchObject({ source: 'external', external_ref: `crm-deal-${k}`, status: 'confirmed' });
    expect(created.total_price).toBeGreaterThan(0);
    const count = await ctx.db
      .selectFrom('bookings')
      .select('id')
      .where('business_id', '=', s.business.id)
      .where('external_ref', '=', `crm-deal-${k}`)
      .execute();
    expect(count).toHaveLength(1);

    // Without a key, a second create of the same slot is rejected by the overlap guarantee.
    const dup = await ctx.app.inject({
      ...req,
      headers: s.h,
      payload: { ...req.payload, external_ref: undefined },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('SLOT_TAKEN');
  });

  it('PATCH supports If-Match, move, cancel; cancelled booking cannot be revived', async () => {
    const s = await withKey();
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const stale = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'if-match': '"7"' },
      payload: { comment: 'x' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({ code: 'VERSION_CONFLICT', details: { current_version: 1 } });

    const later = new Date(b.starts_at.getTime() + 3_600_000);
    const moved = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'if-match': '"1"' },
      payload: { starts_at: later.toISOString() },
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().starts_at).toBe(later.toISOString());
    expect(moved.headers.etag).toBe(`"${moved.json().version}"`);

    const cancelled = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'if-match': moved.headers.etag as string },
      payload: { status: 'cancelled', cancel_reason: 'CRM' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({
      status: 'cancelled',
      cancelled_by: 'external',
      cancel_reason: 'CRM',
    });

    const revive = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: s.h,
      payload: { version: cancelled.json().version, status: 'confirmed' },
    });
    expect(revive.statusCode).toBe(409);
    expect(revive.json().error.code).toBe('INVALID_TRANSITION');

    const extRef = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: s.h,
      payload: { external_ref: 'deal-777', payment_status: 'refunded' },
    });
    expect(extRef.statusCode).toBe(200);
    expect(extRef.json()).toMatchObject({
      external_ref: 'deal-777',
      payment_status: 'refunded',
      status: 'cancelled',
    });
  });

  it('one PATCH = one change: a single version bump and a single webhook event, no intermediate states', async () => {
    const s = await withKey();
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const later = new Date(b.starts_at.getTime() + 3_600_000);
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'if-match': '"1"' },
      payload: {
        starts_at: later.toISOString(),
        payment_status: 'paid',
        external_ref: 'deal-one',
        status: 'cancelled',
        cancel_reason: 'Перенос и отмена',
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      version: 2,
      status: 'cancelled',
      payment_status: 'paid',
      external_ref: 'deal-one',
      starts_at: later.toISOString(),
    });
    const events = await ctx.db
      .selectFrom('outbox_events')
      .select(['type', 'source', 'payload'])
      .where('aggregate_id', '=', b.id)
      .orderBy('seq')
      .execute();
    expect(events.map((e) => e.type)).toEqual(['booking.created', 'booking.cancelled']);
    const last = events[1]!.payload as { previous: Record<string, unknown>; booking: { version: number } };
    expect(last.booking.version).toBe(2);
    expect(last.previous).toMatchObject({
      starts_at: b.starts_at.toISOString(),
      payment_status: 'unpaid',
      external_ref: null,
      status: 'confirmed',
    });
  });

  it('validates Idempotency-Key length and request bodies', async () => {
    const s = await withKey();
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const long = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'idempotency-key': 'x'.repeat(256) },
      payload: { comment: 'x' },
    });
    expect(long.statusCode).toBe(400);
    const bad = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: s.h,
      payload: { status: 'nope' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
  });
});
