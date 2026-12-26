/**
 * Inbound webhooks from the external system: replay, duplicates, out-of-order delivery, forged / stale / tampered
 * signatures, unknown targets — each event has at most one effect and every repeat gets the same answer.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { computeSignature } from '@hb/shared/webhook-signature';
import type { TestContext } from '../helpers';
import {
  adminCreate,
  bookingPayload,
  createEndpoint,
  createHardContext,
  createWorld,
  errCode,
  inbound,
  NOW,
  NOW_SEC,
  type World,
} from './hard-helpers';

let ctx: TestContext;
let w: World;
let ep: { id: string; secret: string };
let dayN = 0;

beforeAll(async () => {
  ctx = await createHardContext(20);
  ctx.clock.current = NOW;
  w = await createWorld(ctx, { halls: 1 });
  ep = await createEndpoint(ctx, w);
});
afterAll(async () => {
  await ctx?.close();
});

async function newBooking(extra: object = {}) {
  dayN += 1;
  const date = new Date(Date.UTC(2030, 1, 1) + dayN * 86400000).toISOString().slice(0, 10);
  const r = await adminCreate(ctx, w, bookingPayload(w.halls[0]!.id, date, '10:00', '11:00', extra));
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string; version: number; status: string };
}

async function events(bookingId: string) {
  return ctx.db
    .selectFrom('outbox_events')
    .select(['type', 'source'])
    .where('aggregate_id', '=', bookingId)
    .orderBy('seq')
    .execute();
}
async function storedInbound() {
  return ctx.db
    .selectFrom('inbound_events')
    .select(['event_id', 'result_status'])
    .where('endpoint_id', '=', ep.id)
    .execute();
}
const at = NOW.toISOString();
let evN = 0;
const evId = (p: string) => `${p}-${++evN}`;

describe('replay and duplicates', () => {
  it('the same event twice: one effect, the same status and body, second marked as replayed', async () => {
    const b = await newBooking({ status: 'pending' });
    const req = inbound(ep, {
      event_id: evId('dup'),
      type: 'booking.status_changed',
      booking_id: b.id,
      status: 'confirmed',
      occurred_at: at,
    });
    const r1 = await ctx.app.inject(req);
    const r2 = await ctx.app.inject(req);
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toMatchObject({ result: 'applied', status: 'confirmed' });
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toEqual(r1.json());
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expect(r1.headers['idempotent-replayed']).toBeUndefined();
    expect(await events(b.id)).toEqual([
      { type: 'booking.created', source: 'admin' },
      { type: 'booking.updated', source: 'external' },
    ]);
  });

  it('a re-signed retry (new timestamp, same event_id) is still a duplicate', async () => {
    const b = await newBooking();
    const body = {
      event_id: evId('resign'),
      type: 'booking.cancelled',
      booking_id: b.id,
      reason: 'CRM',
      occurred_at: at,
    };
    const r1 = await ctx.app.inject(inbound(ep, body));
    const r2 = await ctx.app.inject(inbound(ep, body, { nowSec: NOW_SEC + 120 }));
    expect([r1.statusCode, r2.statusCode]).toEqual([200, 200]);
    expect(r2.json()).toEqual(r1.json());
    expect((await events(b.id)).filter((e) => e.type === 'booking.cancelled')).toHaveLength(1);
  });

  it('same event_id with a different payload is NOT applied again (event_id is the dedupe key)', async () => {
    const b1 = await newBooking({ status: 'pending' });
    const b2 = await newBooking({ status: 'pending' });
    const id = evId('collide');
    const r1 = await ctx.app.inject(
      inbound(ep, {
        event_id: id,
        type: 'booking.status_changed',
        booking_id: b1.id,
        status: 'confirmed',
        occurred_at: at,
      }),
    );
    const r2 = await ctx.app.inject(
      inbound(ep, { event_id: id, type: 'booking.cancelled', booking_id: b2.id, occurred_at: at }),
    );
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toEqual(r1.json());
    const b2now = await ctx.db
      .selectFrom('bookings')
      .select('status')
      .where('id', '=', b2.id)
      .executeTakeFirstOrThrow();
    expect(b2now.status).toBe('pending');
  });

  it('a cancel repeated under NEW event ids is applied once; later copies are a stored 200 noop', async () => {
    const b = await newBooking();
    const r1 = await ctx.app.inject(
      inbound(ep, { event_id: evId('c'), type: 'booking.cancelled', booking_id: b.id, occurred_at: at }),
    );
    const r2 = await ctx.app.inject(
      inbound(ep, { event_id: evId('c'), type: 'booking.cancelled', booking_id: b.id, occurred_at: at }),
    );
    expect(r1.statusCode).toBe(200);
    // Sequential requests → deterministic contract: cancelling an already cancelled booking is a no-op for the
    // desired state (200 noop, stored and replayed like any other outcome), never a second booking.cancelled.
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toMatchObject({ result: 'noop', status: 'cancelled' });
    const replay = await ctx.app.inject(
      inbound(ep, {
        event_id: r2.json().event_id,
        type: 'booking.cancelled',
        booking_id: b.id,
        occurred_at: at,
      }),
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect((await events(b.id)).filter((e) => e.type === 'booking.cancelled')).toHaveLength(1);
  });
});

describe('out-of-order delivery', () => {
  it('cancel arrives before an older status change: booking stays cancelled, the late event is a stored 409', async () => {
    const b = await newBooking({ status: 'pending' });
    const older = {
      event_id: evId('ooo-old'),
      type: 'booking.status_changed',
      booking_id: b.id,
      status: 'confirmed',
      occurred_at: new Date(NOW.getTime() - 60_000).toISOString(),
    };
    const newer = {
      event_id: evId('ooo-new'),
      type: 'booking.cancelled',
      booking_id: b.id,
      reason: 'CRM',
      occurred_at: at,
    };
    const r1 = await ctx.app.inject(inbound(ep, newer));
    const r2 = await ctx.app.inject(inbound(ep, older));
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(409);
    expect(errCode(r2)).toBe('INVALID_TRANSITION');
    const again = await ctx.app.inject(inbound(ep, older));
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual(r2.json());
    expect(again.headers['idempotent-replayed']).toBe('true');
    const row = await ctx.db
      .selectFrom('bookings')
      .select(['status', 'cancelled_by'])
      .where('id', '=', b.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'cancelled', cancelled_by: 'external' });
    // the freed slot can be booked again
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: apiPaths.booking(w.business.id, b.id),
          headers: w.owner.headers,
        })
      ).json().status,
    ).toBe('cancelled');
  });

  it('event for a booking that does not exist yet → stored 404; it stays 404 on replay even after the booking appears', async () => {
    const ref = `crm-${Date.now()}`;
    const body = {
      event_id: evId('early'),
      type: 'booking.status_changed',
      external_ref: ref,
      status: 'confirmed',
      occurred_at: at,
    };
    const r1 = await ctx.app.inject(inbound(ep, body));
    expect(r1.statusCode).toBe(404);
    const b = await newBooking({ status: 'pending' });
    await ctx.db.updateTable('bookings').set({ external_ref: ref }).where('id', '=', b.id).execute();
    const r2 = await ctx.app.inject(inbound(ep, body));
    expect(r2.statusCode).toBe(404);
    expect(r2.json()).toEqual(r1.json());
    expect(
      (await ctx.db.selectFrom('bookings').select('status').where('id', '=', b.id).executeTakeFirstOrThrow())
        .status,
    ).toBe('pending');
    // a NEW event id is processed normally
    const r3 = await ctx.app.inject(inbound(ep, { ...body, event_id: evId('early') }));
    expect(r3.statusCode).toBe(200);
    expect(r3.json()).toMatchObject({ status: 'confirmed', result: 'applied' });
  });

  it('out of order, per field: an older event applies only the fields no newer event set; fully stale → 409', async () => {
    const b = await newBooking({ status: 'confirmed' });
    const t1 = new Date(NOW.getTime() - 120_000).toISOString();
    const t2 = new Date(NOW.getTime() - 60_000).toISOString();
    // The CRM reported "confirmed + paid" at t1 and "pending" at t2; the t2 webhook (status only) arrives first.
    const newer = {
      event_id: evId('rev-new'),
      type: 'booking.status_changed',
      booking_id: b.id,
      status: 'pending',
      occurred_at: t2,
    };
    const older = {
      event_id: evId('rev-old'),
      type: 'booking.status_changed',
      booking_id: b.id,
      status: 'confirmed',
      payment_status: 'paid',
      occurred_at: t1,
    };
    const r1 = await ctx.app.inject(inbound(ep, newer));
    expect(r1.json()).toMatchObject({ result: 'applied', status: 'pending' });
    const r2 = await ctx.app.inject(inbound(ep, older));
    expect(r2.statusCode).toBe(200);
    // status is stale (t2 > t1 set it), payment_status was never set by a newer event → applied.
    expect(r2.json()).toMatchObject({
      result: 'applied',
      status: 'pending',
      payment_status: 'paid',
      stale_fields: ['status'],
    });
    const row = await ctx.db
      .selectFrom('bookings')
      .select(['status', 'payment_status', 'version'])
      .where('id', '=', b.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'pending', payment_status: 'paid', version: 3 });
    expect((await events(b.id)).map((e) => e.type)).toEqual([
      'booking.created',
      'booking.updated',
      'booking.updated',
    ]);
    // A noop status event advances the status watermark: same status at t3, then an older t2.5 cancel is stale.
    const t3 = new Date(NOW.getTime() - 30_000).toISOString();
    const noop = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('rev-noop'),
        type: 'booking.status_changed',
        booking_id: b.id,
        status: 'pending',
        occurred_at: t3,
      }),
    );
    expect(noop.json().result).toBe('noop');
    const midBody = {
      event_id: evId('rev-mid'),
      type: 'booking.cancelled',
      booking_id: b.id,
      occurred_at: new Date(NOW.getTime() - 45_000).toISOString(),
    };
    const between = await ctx.app.inject(inbound(ep, midBody));
    // Not applied → not a 2xx: the sender sees the event was rejected as stale (stored, replayed on repeat).
    expect(between.statusCode).toBe(409);
    expect(between.json().error).toMatchObject({
      code: 'STALE_EVENT',
      details: { stale_fields: ['status'], status: 'pending' },
    });
    const again = await ctx.app.inject(inbound(ep, midBody));
    expect(again.statusCode).toBe(409);
    expect(again.headers['idempotent-replayed']).toBe('true');
    const stored = await ctx.db
      .selectFrom('inbound_events')
      .select(['result_status', 'booking_id'])
      .where('event_id', '=', midBody.event_id)
      .executeTakeFirstOrThrow();
    expect(stored).toEqual({ result_status: 409, booking_id: b.id });
  });

  it('a payment-only event that overtakes a cancellation never hides it: the booking ends up cancelled', async () => {
    const b = await newBooking({ status: 'confirmed' });
    const refund = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('refund-first'),
        type: 'booking.status_changed',
        booking_id: b.id,
        payment_status: 'refunded',
        occurred_at: new Date(NOW.getTime() - 59_000).toISOString(),
      }),
    );
    expect(refund.json()).toMatchObject({ result: 'applied', payment_status: 'refunded' });
    const cancel = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('cancel-late'),
        type: 'booking.cancelled',
        booking_id: b.id,
        reason: 'клиент отказался',
        occurred_at: new Date(NOW.getTime() - 60_000).toISOString(),
      }),
    );
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json()).toMatchObject({
      result: 'applied',
      status: 'cancelled',
      payment_status: 'refunded',
    });
    const row = await ctx.db
      .selectFrom('bookings')
      .select(['status', 'payment_status', 'cancelled_by'])
      .where('id', '=', b.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'cancelled', payment_status: 'refunded', cancelled_by: 'external' });
  });

  it('watermarks are per endpoint: another system’s newer events do not make this one’s stale', async () => {
    const other = await createEndpoint(ctx, w);
    const b = await newBooking({ status: 'confirmed' });
    const r1 = await ctx.app.inject(
      inbound(other, {
        event_id: evId('other-sys'),
        type: 'booking.status_changed',
        booking_id: b.id,
        status: 'pending',
        occurred_at: NOW.toISOString(),
      }),
    );
    expect(r1.json()).toMatchObject({ result: 'applied', status: 'pending' });
    const r2 = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('this-sys'),
        type: 'booking.cancelled',
        booking_id: b.id,
        occurred_at: new Date(NOW.getTime() - 120_000).toISOString(),
      }),
    );
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toMatchObject({ result: 'applied', status: 'cancelled' });
  });

  it('occurred_at more than 5 minutes in the future → 400, not stored, and later events still apply', async () => {
    const b = await newBooking({ status: 'confirmed' });
    const future = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('future'),
        type: 'booking.status_changed',
        booking_id: b.id,
        payment_status: 'paid',
        occurred_at: '2099-01-01T00:00:00Z',
      }),
    );
    expect(future.statusCode).toBe(400);
    expect(errCode(future)).toBe('VALIDATION_ERROR');
    expect((await storedInbound()).some((e) => e.event_id.startsWith('future'))).toBe(false);
    // A little clock skew (< 5 min) is fine.
    const skewed = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('skew'),
        type: 'booking.status_changed',
        booking_id: b.id,
        payment_status: 'paid',
        occurred_at: new Date(NOW.getTime() + 120_000).toISOString(),
      }),
    );
    expect(skewed.statusCode).toBe(200);
    const cancel = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('after-future'),
        type: 'booking.cancelled',
        booking_id: b.id,
        occurred_at: NOW.toISOString(),
      }),
    );
    expect(cancel.json()).toMatchObject({ result: 'applied', status: 'cancelled' });
  });

  it('rejected events (409) are stored with the booking they were about', async () => {
    const b = await newBooking({ status: 'confirmed' });
    await ctx.app.inject(
      inbound(ep, { event_id: evId('kill'), type: 'booking.cancelled', booking_id: b.id, occurred_at: at }),
    );
    const revive = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('revive'),
        type: 'booking.status_changed',
        booking_id: b.id,
        status: 'confirmed',
        occurred_at: at,
      }),
    );
    expect(revive.statusCode).toBe(409);
    expect(errCode(revive)).toBe('INVALID_TRANSITION');
    const log = await ctx.app.inject({
      method: 'GET',
      url: `${apiPaths.inboundEvents(w.business.id)}?endpoint_id=${ep.id}`,
      headers: w.owner.headers,
    });
    const row = (
      log.json().items as { event_id: string; booking_id: string | null; result_status: number }[]
    ).find((e) => e.event_id.startsWith('revive'));
    expect(row).toMatchObject({ result_status: 409, booking_id: b.id });
  });

  it('status ping-pong with equal occurred_at applies in arrival order, one event each', async () => {
    const b = await newBooking({ status: 'pending' });
    for (const status of ['confirmed', 'pending', 'confirmed']) {
      const r = await ctx.app.inject(
        inbound(ep, {
          event_id: evId('pp'),
          type: 'booking.status_changed',
          booking_id: b.id,
          status,
          occurred_at: at,
        }),
      );
      expect(r.statusCode).toBe(200);
      expect(r.json().status).toBe(status);
    }
    expect((await events(b.id)).filter((e) => e.source === 'external')).toHaveLength(3);
    const same = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('pp'),
        type: 'booking.status_changed',
        booking_id: b.id,
        status: 'confirmed',
        occurred_at: at,
      }),
    );
    expect(same.json().result).toBe('noop');
    expect((await events(b.id)).filter((e) => e.source === 'external')).toHaveLength(3);
  });
});

describe('signatures', () => {
  const body = () => ({
    event_id: evId('sig'),
    type: 'booking.cancelled',
    booking_id: '00000000-0000-4000-8000-000000000000',
    occurred_at: at,
  });

  it('every forged / stale / tampered variant → 401, nothing stored, no effect', async () => {
    const b = await newBooking();
    const before = (await storedInbound()).length;
    const good = { event_id: evId('forge'), type: 'booking.cancelled', booking_id: b.id, occurred_at: at };
    const raw = JSON.stringify(good);
    const base = inbound(ep, good);
    const ts = base.headers['X-Webhook-Timestamp']!;
    const sig = base.headers['X-Webhook-Signature']!;
    const variants: { name: string; headers: Record<string, string>; payload: string }[] = [
      { name: 'wrong secret', ...pick(inbound(ep, good, { secret: 'whsec_wrong_secret_0000000000' })) },
      {
        name: 'tampered body',
        headers: base.headers,
        payload: raw.replace('booking.cancelled', 'booking.status_changed'),
      },
      { name: 'whitespace added', headers: base.headers, payload: `${raw} ` },
      { name: 'stale 301s', ...pick(inbound(ep, good, { nowSec: NOW_SEC - 301 })) },
      { name: 'future 301s', ...pick(inbound(ep, good, { nowSec: NOW_SEC + 301 })) },
      {
        name: 'timestamp swapped',
        headers: { ...base.headers, 'X-Webhook-Timestamp': String(Number(ts) + 1) },
        payload: raw,
      },
      {
        name: 'no prefix',
        headers: { ...base.headers, 'X-Webhook-Signature': sig.replace('sha256=', '') },
        payload: raw,
      },
      {
        name: 'uppercase hex',
        headers: { ...base.headers, 'X-Webhook-Signature': `sha256=${sig.slice(7).toUpperCase()}` },
        payload: raw,
      },
      {
        name: 'truncated',
        headers: { ...base.headers, 'X-Webhook-Signature': sig.slice(0, -2) },
        payload: raw,
      },
      { name: 'empty signature', headers: { ...base.headers, 'X-Webhook-Signature': '' }, payload: raw },
      { name: 'no signature', headers: omit(base.headers, 'X-Webhook-Signature'), payload: raw },
      { name: 'no timestamp', headers: omit(base.headers, 'X-Webhook-Timestamp'), payload: raw },
      {
        name: 'ms timestamp',
        headers: {
          ...base.headers,
          'X-Webhook-Timestamp': `${ts}000`,
          'X-Webhook-Signature': computeSignature(ep.secret, `${ts}000`, raw),
        },
        payload: raw,
      },
      {
        name: 'negative timestamp',
        headers: {
          ...base.headers,
          'X-Webhook-Timestamp': `-${ts}`,
          'X-Webhook-Signature': computeSignature(ep.secret, `-${ts}`, raw),
        },
        payload: raw,
      },
      {
        name: 'signed without ts',
        headers: { ...base.headers, 'X-Webhook-Signature': computeSignature(ep.secret, '', raw) },
        payload: raw,
      },
    ];
    for (const v of variants) {
      const r = await ctx.app.inject({
        method: 'POST',
        url: apiPaths.inbound(ep.id),
        headers: v.headers,
        payload: v.payload,
      });
      expect(r.statusCode, `${v.name}: ${r.body}`).toBe(401);
      expect(errCode(r)).toBe('INVALID_SIGNATURE');
    }
    expect((await storedInbound()).length).toBe(before);
    const row = await ctx.db
      .selectFrom('bookings')
      .select(['status', 'version'])
      .where('id', '=', b.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'confirmed', version: b.version });
    // positive control: the untouched original is accepted (and only now has an effect)
    const ok = await ctx.app.inject(base);
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it('stale replay of a captured, once-valid request → 401 (replay window is 5 minutes)', async () => {
    const b = await newBooking();
    const captured = inbound(ep, {
      event_id: evId('cap'),
      type: 'booking.cancelled',
      booking_id: b.id,
      occurred_at: at,
    });
    ctx.clock.current = new Date(NOW.getTime() + 301_000);
    try {
      const r = await ctx.app.inject(captured);
      expect(r.statusCode).toBe(401);
    } finally {
      ctx.clock.current = NOW;
    }
    expect(
      (await ctx.db.selectFrom('bookings').select('status').where('id', '=', b.id).executeTakeFirstOrThrow())
        .status,
    ).toBe('confirmed');
  });

  it('unknown endpoint id → 401 (indistinguishable from a bad signature), garbage id → 400', async () => {
    const r = await ctx.app.inject(
      inbound({ id: '6f1c1f9e-0a54-4c55-9c3e-4b7b3a0d2f11', secret: ep.secret }, body()),
    );
    expect(r.statusCode).toBe(401);
    expect(errCode(r)).toBe('INVALID_SIGNATURE');
    const g = await ctx.app.inject({ ...inbound(ep, body()), url: apiPaths.inbound('not-a-uuid') });
    expect(g.statusCode).toBe(400);
  });

  it('after secret rotation the old secret is refused and the new one works', async () => {
    const own = await createEndpoint(ctx, w);
    const rot = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.endpointRotateSecret(w.business.id, own.id),
      headers: w.owner.headers,
    });
    expect(rot.statusCode, rot.body).toBe(200);
    const fresh = rot.json().secret as string;
    expect(fresh).not.toBe(own.secret);
    const b = await newBooking({ status: 'pending' });
    const ev = {
      event_id: evId('rot'),
      type: 'booking.status_changed',
      booking_id: b.id,
      status: 'confirmed',
      occurred_at: at,
    };
    expect((await ctx.app.inject(inbound(own, ev))).statusCode).toBe(401);
    expect((await ctx.app.inject(inbound({ id: own.id, secret: fresh }, ev))).statusCode).toBe(200);
  });

  it('disabled endpoint → 403 and no effect; valid signature but invalid body → 400, not stored', async () => {
    const own = await createEndpoint(ctx, w);
    const b = await newBooking();
    const off = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.endpoint(w.business.id, own.id),
      headers: w.owner.headers,
      payload: { is_active: false },
    });
    expect(off.statusCode).toBe(200);
    const r = await ctx.app.inject(
      inbound(own, { event_id: evId('off'), type: 'booking.cancelled', booking_id: b.id, occurred_at: at }),
    );
    expect(r.statusCode).toBe(403);
    expect(
      (await ctx.db.selectFrom('bookings').select('status').where('id', '=', b.id).executeTakeFirstOrThrow())
        .status,
    ).toBe('confirmed');

    const before = (await storedInbound()).length;
    const invalid = [
      { event_id: evId('bad'), type: 'booking.exploded', booking_id: b.id, occurred_at: at },
      { event_id: evId('bad'), type: 'booking.cancelled', occurred_at: at },
      { event_id: evId('bad'), type: 'booking.status_changed', booking_id: b.id, occurred_at: at },
      {
        event_id: evId('bad'),
        type: 'booking.status_changed',
        booking_id: b.id,
        status: 'deleted',
        occurred_at: at,
      },
      { event_id: '', type: 'booking.cancelled', booking_id: b.id, occurred_at: at },
    ];
    for (const body of invalid) {
      const x = await ctx.app.inject(inbound(ep, body));
      expect(x.statusCode, x.body).toBe(400);
    }
    const notJson = await ctx.app.inject(inbound(ep, {}, { raw: '{"event_id":' }));
    expect(notJson.statusCode).toBe(400);
    expect((await storedInbound()).length).toBe(before);
  });

  it('inbound changes are echoed outbound with source=external, carrying previous values', async () => {
    const b = await newBooking({ status: 'pending' });
    const r = await ctx.app.inject(
      inbound(ep, {
        event_id: evId('echo'),
        type: 'booking.status_changed',
        booking_id: b.id,
        status: 'confirmed',
        payment_status: 'paid',
        occurred_at: at,
      }),
    );
    expect(r.statusCode).toBe(200);
    const ev = await ctx.db
      .selectFrom('outbox_events')
      .select(['type', 'source', 'payload'])
      .where('aggregate_id', '=', b.id)
      .orderBy('seq')
      .execute();
    const ext = ev.filter((e) => e.source === 'external');
    expect(ext.length).toBeGreaterThanOrEqual(1);
    const merged = Object.assign({}, ...ext.map((e) => (e.payload as { previous?: object }).previous));
    expect(merged).toMatchObject({ status: 'pending', payment_status: 'unpaid' });
    expect(
      (ext.at(-1)!.payload as { booking: { status: string; payment_status: string } }).booking,
    ).toMatchObject({ status: 'confirmed', payment_status: 'paid' });
  });
});

function pick(r: { headers: Record<string, string>; payload: string }) {
  return { headers: r.headers, payload: r.payload };
}
function omit(h: Record<string, string>, k: string) {
  const { [k]: _drop, ...rest } = h;
  return rest;
}
