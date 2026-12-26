/**
 * Idempotency-Key on the external REST API: exact replays, conflicting reuse, stored 4xx outcomes, key scoping and
 * expiry. A repeated mutating request must never have a second effect.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import type { TestContext } from '../helpers';
import {
  bookingPayload,
  createApiKey,
  createHardContext,
  createWorld,
  errCode,
  NOW,
  type World,
} from './hard-helpers';

let ctx: TestContext;
let w: World;
let key: string;
let dayN = 0;
let k = 0;
const ik = () => `hard-${process.pid}-${++k}`;
const nextDate = () => new Date(Date.UTC(2030, 2, 1) + ++dayN * 86400000).toISOString().slice(0, 10);

beforeAll(async () => {
  ctx = await createHardContext(20);
  ctx.clock.current = NOW;
  w = await createWorld(ctx, { halls: 2 });
  key = await createApiKey(ctx, w);
});
afterAll(async () => {
  await ctx?.close();
});

const post = (body: object, idem?: string, apiKey = key) =>
  ctx.app.inject({
    method: 'POST',
    url: apiPaths.externalBookings,
    headers: { 'x-api-key': apiKey, ...(idem !== undefined && { 'idempotency-key': idem }) },
    payload: body,
  });
const patch = (id: string, body: object, idem?: string, extra: Record<string, string> = {}) =>
  ctx.app.inject({
    method: 'PATCH',
    url: apiPaths.externalBooking(id),
    headers: { 'x-api-key': key, ...(idem !== undefined && { 'idempotency-key': idem }), ...extra },
    payload: body,
  });
async function countBookings() {
  return (await ctx.db.selectFrom('bookings').select('id').where('business_id', '=', w.business.id).execute())
    .length;
}
async function outbox(id: string) {
  return ctx.db.selectFrom('outbox_events').select('type').where('aggregate_id', '=', id).execute();
}

describe('Idempotency-Key', () => {
  it('same key + same body → identical replay with Idempotent-Replayed, exactly one booking and one event', async () => {
    const body = bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '12:00', { external_ref: 'lead-1' });
    const key1 = ik();
    const before = await countBookings();
    const r1 = await post(body, key1);
    const r2 = await post(body, key1);
    const r3 = await post({ ...body }, key1);
    expect(r1.statusCode).toBe(201);
    for (const r of [r2, r3]) {
      expect(r.statusCode).toBe(201);
      expect(r.json()).toEqual(r1.json());
      expect(r.headers['idempotent-replayed']).toBe('true');
    }
    expect(r1.headers['idempotent-replayed']).toBeUndefined();
    expect(await countBookings()).toBe(before + 1);
    expect(await outbox(r1.json().id)).toHaveLength(1);
  });

  it('JSON key order and insignificant whitespace do not matter; any value change does', async () => {
    const date = nextDate();
    const body = bookingPayload(w.halls[0]!.id, date, '10:00', '11:00');
    const key1 = ik();
    const r1 = await post(body, key1);
    expect(r1.statusCode).toBe(201);
    const reordered = Object.fromEntries(Object.entries(body).reverse());
    const r2 = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.externalBookings,
      headers: { 'x-api-key': key, 'idempotency-key': key1, 'content-type': 'application/json' },
      payload: JSON.stringify(reordered, null, 2),
    });
    expect(r2.statusCode).toBe(201);
    expect(r2.json().id).toBe(r1.json().id);
    for (const changed of [
      { ...body, client_name: 'Другой' },
      { ...body, ends_at: bookingPayload(w.halls[0]!.id, date, '10:00', '12:00').ends_at },
      { ...body, comment: 'x' },
      { ...body, hall_id: w.halls[1]!.id },
    ]) {
      const r = await post(changed, key1);
      expect(r.statusCode, r.body).toBe(422);
      expect(errCode(r)).toBe('IDEMPOTENCY_KEY_REUSED');
    }
    expect(
      (await ctx.db.selectFrom('bookings').select('id').where('hall_id', '=', w.halls[1]!.id).execute())
        .length,
    ).toBe(0);
  });

  it('the same key on a different method/path is a conflicting reuse (422), not a replay', async () => {
    const created = await post(bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '11:00'), ik());
    const id = created.json().id;
    const key1 = ik();
    const p1 = await patch(id, { comment: 'one' }, key1);
    expect(p1.statusCode).toBe(200);
    const other = await post(bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '11:00'), key1);
    expect(other.statusCode).toBe(422);
    const created2 = await post(bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '11:00'), ik());
    const p2 = await patch(created2.json().id, { comment: 'one' }, key1);
    expect(p2.statusCode).toBe(422);
    expect(errCode(p2)).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(
      (
        await ctx.db
          .selectFrom('bookings')
          .select('comment')
          .where('id', '=', created2.json().id)
          .executeTakeFirstOrThrow()
      ).comment,
    ).toBeNull();
  });

  it('a replayed PATCH is not applied twice (version bumps once, one event)', async () => {
    const b = (await post(bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '11:00'), ik())).json();
    const key1 = ik();
    const body = { version: b.version, comment: 'paid in CRM', payment_status: 'paid' };
    const r1 = await patch(b.id, body, key1);
    expect(r1.statusCode, r1.body).toBe(200);
    const r2 = await patch(b.id, body, key1);
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toEqual(r1.json());
    expect(r2.headers['idempotent-replayed']).toBe('true');
    // without the key the same stale version is rejected — proving the replay did not re-execute
    const r3 = await patch(b.id, body);
    expect(r3.statusCode).toBe(409);
    expect(errCode(r3)).toBe('VERSION_CONFLICT');
    const row = await ctx.db
      .selectFrom('bookings')
      .select('version')
      .where('id', '=', b.id)
      .executeTakeFirstOrThrow();
    expect(row.version).toBe(r1.json().version);
    expect((await outbox(b.id)).length).toBe(1 + (r1.json().version - b.version));
  });

  it('a 4xx outcome is stored: the replay answers 409 SLOT_TAKEN even after the slot became free', async () => {
    const date = nextDate();
    const blocker = (await post(bookingPayload(w.halls[0]!.id, date, '10:00', '12:00'), ik())).json();
    const key1 = ik();
    const body = bookingPayload(w.halls[0]!.id, date, '11:00', '12:00');
    const r1 = await post(body, key1);
    expect(r1.statusCode).toBe(409);
    expect(errCode(r1)).toBe('SLOT_TAKEN');
    const cancel = await patch(blocker.id, { version: blocker.version, status: 'cancelled' });
    expect(cancel.statusCode).toBe(200);
    const r2 = await post(body, key1);
    expect(r2.statusCode).toBe(409);
    expect(r2.json()).toEqual(r1.json());
    expect(r2.headers['idempotent-replayed']).toBe('true');
    // a new key books the now-free slot
    expect((await post(body, ik())).statusCode).toBe(201);
  });

  it('validation errors (400) are not stored: fixing the body under the same key works', async () => {
    const key1 = ik();
    const date = nextDate();
    const bad = await post(
      { ...bookingPayload(w.halls[0]!.id, date, '10:00', '11:00'), client_phone: 'nope' },
      key1,
    );
    expect(bad.statusCode).toBe(400);
    const good = await post(bookingPayload(w.halls[0]!.id, date, '10:00', '11:00'), key1);
    expect(good.statusCode, good.body).toBe(201);
  });

  it('keys are scoped per API key: the same key string under another API key is independent', async () => {
    const key2 = await createApiKey(ctx, w);
    const shared = ik();
    const r1 = await post(bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '11:00'), shared);
    const r2 = await post(bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '11:00'), shared, key2);
    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(201);
    expect(r2.json().id).not.toBe(r1.json().id);
    // another business's key never sees our stored response
    const other = await createWorld(ctx, { halls: 1 });
    const otherKey = await createApiKey(ctx, other);
    const r3 = await post(bookingPayload(other.halls[0]!.id, nextDate(), '10:00', '11:00'), shared, otherKey);
    expect(r3.statusCode).toBe(201);
    expect(r3.json().id).not.toBe(r1.json().id);
    expect(r3.body).not.toContain(w.business.id);
  });

  it('keys expire after 24h: an old key is processed as new', async () => {
    const key1 = ik();
    const date = nextDate();
    const r1 = await post(bookingPayload(w.halls[0]!.id, date, '10:00', '11:00'), key1);
    expect(r1.statusCode).toBe(201);
    ctx.clock.current = new Date(NOW.getTime() + 24 * 3600 * 1000 + 1000);
    try {
      const r2 = await post(bookingPayload(w.halls[0]!.id, date, '12:00', '13:00'), key1);
      expect(r2.statusCode, r2.body).toBe(201);
      expect(r2.json().id).not.toBe(r1.json().id);
      expect(r2.headers['idempotent-replayed']).toBeUndefined();
    } finally {
      ctx.clock.current = NOW;
    }
  });

  it('malformed keys → 400 before any effect', async () => {
    const before = await countBookings();
    const tooLong = await post(bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '11:00'), 'x'.repeat(256));
    expect(tooLong.statusCode).toBe(400);
    const empty = await post(bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '11:00'), '');
    expect(empty.statusCode).toBe(400);
    expect(await countBookings()).toBe(before);
  });

  it('without a key, a retried POST creates a second booking or 409 — keys are what makes retries safe', async () => {
    const body = bookingPayload(w.halls[0]!.id, nextDate(), '10:00', '11:00');
    expect((await post(body)).statusCode).toBe(201);
    const again = await post(body);
    expect(again.statusCode).toBe(409);
    expect(errCode(again)).toBe('SLOT_TAKEN');
  });
});
