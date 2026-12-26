import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { createTestContext, type TestContext } from './helpers';
import { makeBooking, SECRET, setupIntegration, signedInbound } from './integrations-fixtures';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});

let n = 0;
const eventId = () => `evt-${process.pid}-${++n}`;
const occurred_at = () => new Date().toISOString();

async function bookingRow(id: string) {
  return ctx.db.selectFrom('bookings').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}
async function eventsFor(id: string) {
  return ctx.db
    .selectFrom('outbox_events')
    .selectAll()
    .where('aggregate_id', '=', id)
    .orderBy('seq')
    .execute();
}

describe('inbound webhooks: authentication', () => {
  it('rejects bad signature, wrong secret, stale or missing timestamp and unknown endpoints with 401', async () => {
    const s = await setupIntegration(ctx);
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const body = {
      event_id: eventId(),
      type: 'booking.cancelled',
      booking_id: b.id,
      occurred_at: occurred_at(),
    };

    const wrongSecret = await ctx.app.inject(
      signedInbound(s.endpoint.id, body, { secret: 'whsec_nope_nope_nope' }),
    );
    expect(wrongSecret.statusCode).toBe(401);
    expect(wrongSecret.json().error.code).toBe('INVALID_SIGNATURE');

    const stale = await ctx.app.inject(
      signedInbound(s.endpoint.id, body, { nowSec: Math.floor(Date.now() / 1000) - 301 }),
    );
    expect(stale.statusCode).toBe(401);
    expect(stale.json().error.message).toMatch(/устарела/);

    const future = await ctx.app.inject(
      signedInbound(s.endpoint.id, body, { nowSec: Math.floor(Date.now() / 1000) + 400 }),
    );
    expect(future.statusCode).toBe(401);

    // Body tampered after signing.
    const req = signedInbound(s.endpoint.id, body);
    const tampered = await ctx.app.inject({
      ...req,
      payload: req.payload.replace('booking.cancelled', 'booking.status_changed'),
    });
    expect(tampered.statusCode).toBe(401);

    const unsigned = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.inbound(s.endpoint.id),
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(body),
    });
    expect(unsigned.statusCode).toBe(401);

    const unknown = await ctx.app.inject(signedInbound('00000000-0000-4000-8000-000000000000', body));
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error.code).toBe('INVALID_SIGNATURE');

    // Nothing happened and nothing was stored.
    expect((await bookingRow(b.id)).status).toBe('confirmed');
    const stored = await ctx.db
      .selectFrom('inbound_events')
      .select('id')
      .where('event_id', '=', body.event_id)
      .execute();
    expect(stored).toHaveLength(0);
  });

  it('cannot be used against another tenant: endpoint of business A cannot touch bookings of business B', async () => {
    const a = await setupIntegration(ctx);
    const bTenant = await setupIntegration(ctx);
    const foreign = await makeBooking(ctx.db, bTenant.business, bTenant.hall.id);
    const res = await ctx.app.inject(
      signedInbound(a.endpoint.id, {
        event_id: eventId(),
        type: 'booking.cancelled',
        booking_id: foreign.id,
        occurred_at: occurred_at(),
      }),
    );
    expect(res.statusCode).toBe(404);
    expect((await bookingRow(foreign.id)).status).toBe('confirmed');
  });

  it('inactive endpoint → 403, invalid body → 400 (not stored)', async () => {
    const s = await setupIntegration(ctx, { is_active: false });
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const off = await ctx.app.inject(
      signedInbound(s.endpoint.id, {
        event_id: eventId(),
        type: 'booking.cancelled',
        booking_id: b.id,
        occurred_at: occurred_at(),
      }),
    );
    expect(off.statusCode).toBe(403);

    const on = await setupIntegration(ctx);
    const bad = await ctx.app.inject(
      signedInbound(on.endpoint.id, {
        event_id: eventId(),
        type: 'booking.status_changed',
        occurred_at: occurred_at(),
      }),
    );
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
    // Same details shape as every other route: [{ path: '/a/b', message }] — not raw zod issues.
    const malformed = await ctx.app.inject(
      signedInbound(on.endpoint.id, {
        event_id: eventId(),
        type: 'booking.cancelled',
        booking_id: 'not-a-uuid',
        occurred_at: occurred_at(),
      }),
    );
    expect(malformed.statusCode).toBe(400);
    const details = malformed.json().error.details as Record<string, unknown>[];
    expect(details).toContainEqual({ path: '/booking_id', message: expect.any(String) });
    for (const d of details) expect(Object.keys(d).sort()).toEqual(['message', 'path']);
    const badJson = await ctx.app.inject(signedInbound(on.endpoint.id, {}, { raw: '{not json' }));
    expect(badJson.statusCode).toBe(400);
  });
});

describe('inbound webhooks: effects and dedupe', () => {
  it('cancel from the external system frees the slot, emits booking.cancelled with source=external', async () => {
    const s = await setupIntegration(ctx);
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const res = await ctx.app.inject(
      signedInbound(s.endpoint.id, {
        event_id: eventId(),
        type: 'booking.cancelled',
        booking_id: b.id,
        reason: 'Клиент отказался',
        occurred_at: occurred_at(),
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ result: 'applied', booking_id: b.id, status: 'cancelled' });
    const row = await bookingRow(b.id);
    expect(row).toMatchObject({
      status: 'cancelled',
      cancelled_by: 'external',
      cancel_reason: 'Клиент отказался',
    });
    const evs = await eventsFor(b.id);
    expect(evs.map((e) => [e.type, e.source])).toEqual([
      ['booking.created', 'admin'],
      ['booking.cancelled', 'external'],
    ]);
    // Slot is free again: the same time can be booked.
    await expect(
      ctx.db
        .insertInto('bookings')
        .values({
          business_id: s.business.id,
          hall_id: s.hall.id,
          client_name: 'X',
          client_phone: '+79990000000',
          starts_at: row.starts_at,
          ends_at: row.ends_at,
          total_price: 0,
          price_breakdown: JSON.stringify({}),
          source: 'admin',
        })
        .execute(),
    ).resolves.toBeTruthy();
  });

  it('duplicate event → same response replayed, exactly one effect and one outbound event', async () => {
    const s = await setupIntegration(ctx);
    const b = await makeBooking(ctx.db, s.business, s.hall.id, { status: 'pending' });
    const body = {
      event_id: eventId(),
      type: 'booking.status_changed',
      booking_id: b.id,
      status: 'confirmed',
      occurred_at: occurred_at(),
    };
    const first = await ctx.app.inject(signedInbound(s.endpoint.id, body));
    const second = await ctx.app.inject(signedInbound(s.endpoint.id, body));
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(first.json().result).toBe('applied');
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const row = await bookingRow(b.id);
    expect(row).toMatchObject({ status: 'confirmed', version: 2 });
    expect((await eventsFor(b.id)).filter((e) => e.source === 'external')).toHaveLength(1);
    const stored = await ctx.db
      .selectFrom('inbound_events')
      .selectAll()
      .where('event_id', '=', body.event_id)
      .execute();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      result_status: 200,
      booking_id: b.id,
      type: 'booking.status_changed',
      duplicate_count: 1, // the repeat is recorded on the stored event (no second row, no second effect)
    });
    expect(stored[0]!.last_duplicate_at).toBeInstanceOf(Date);

    // The admin log marks it as a duplicate.
    const log = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.inboundEvents(s.business.id),
      headers: s.owner.headers,
    });
    const item = log.json().items.find((i: { event_id: string }) => i.event_id === body.event_id);
    expect(item).toMatchObject({ duplicate_count: 1, last_duplicate_at: expect.any(String) });
  });

  it('concurrent duplicates are applied once', async () => {
    const s = await setupIntegration(ctx);
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const body = {
      event_id: eventId(),
      type: 'booking.cancelled',
      booking_id: b.id,
      occurred_at: occurred_at(),
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => ctx.app.inject(signedInbound(s.endpoint.id, body))),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(results.map((r) => r.body)).size).toBe(1);
    expect((await eventsFor(b.id)).filter((e) => e.type === 'booking.cancelled')).toHaveLength(1);
    const stored = await ctx.db
      .selectFrom('inbound_events')
      .select('duplicate_count')
      .where('event_id', '=', body.event_id)
      .executeTakeFirstOrThrow();
    expect(stored.duplicate_count).toBe(4);
    expect((await bookingRow(b.id)).version).toBe(2);
  });

  it('same event id from a different endpoint is a different event', async () => {
    const s = await setupIntegration(ctx);
    const other = await ctx.db
      .insertInto('integration_endpoints')
      .values({
        business_id: s.business.id,
        name: 'second',
        url: 'http://x.test',
        secret: 'whsec_second_secret__',
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const b = await makeBooking(ctx.db, s.business, s.hall.id, { status: 'pending' });
    const id = eventId();
    const r1 = await ctx.app.inject(
      signedInbound(s.endpoint.id, {
        event_id: id,
        type: 'booking.status_changed',
        booking_id: b.id,
        status: 'confirmed',
        occurred_at: occurred_at(),
      }),
    );
    const r2 = await ctx.app.inject(
      signedInbound(
        other.id,
        {
          event_id: id,
          type: 'booking.status_changed',
          booking_id: b.id,
          payment_status: 'paid',
          occurred_at: occurred_at(),
        },
        { secret: 'whsec_second_secret__' },
      ),
    );
    expect(r1.json().result).toBe('applied');
    expect(r2.json()).toMatchObject({ result: 'applied', status: 'confirmed', payment_status: 'paid' });
  });

  it('unknown booking → 404 stored and replayed', async () => {
    const s = await setupIntegration(ctx);
    const body = {
      event_id: eventId(),
      type: 'booking.cancelled',
      booking_id: '11111111-1111-4111-8111-111111111111',
      occurred_at: occurred_at(),
    };
    const first = await ctx.app.inject(signedInbound(s.endpoint.id, body));
    expect(first.statusCode).toBe(404);
    expect(first.json().error.code).toBe('NOT_FOUND');
    const second = await ctx.app.inject(signedInbound(s.endpoint.id, body));
    expect(second.statusCode).toBe(404);
    expect(second.json()).toEqual(first.json());
    const stored = await ctx.db
      .selectFrom('inbound_events')
      .selectAll()
      .where('event_id', '=', body.event_id)
      .executeTakeFirstOrThrow();
    expect(stored).toMatchObject({ result_status: 404, booking_id: null });
  });

  it('invalid transition (reviving a cancelled booking) → 409 stored; cancel of cancelled → noop', async () => {
    const s = await setupIntegration(ctx);
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    await ctx.app.inject(
      signedInbound(s.endpoint.id, {
        event_id: eventId(),
        type: 'booking.cancelled',
        booking_id: b.id,
        occurred_at: occurred_at(),
      }),
    );
    const revive = {
      event_id: eventId(),
      type: 'booking.status_changed',
      booking_id: b.id,
      status: 'confirmed',
      occurred_at: occurred_at(),
    };
    const r1 = await ctx.app.inject(signedInbound(s.endpoint.id, revive));
    expect(r1.statusCode).toBe(409);
    expect(r1.json().error.code).toBe('INVALID_TRANSITION');
    const r2 = await ctx.app.inject(signedInbound(s.endpoint.id, revive));
    expect(r2.statusCode).toBe(409);
    expect(r2.json()).toEqual(r1.json());

    const again = await ctx.app.inject(
      signedInbound(s.endpoint.id, {
        event_id: eventId(),
        type: 'booking.cancelled',
        booking_id: b.id,
        occurred_at: occurred_at(),
      }),
    );
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ result: 'noop', status: 'cancelled' });
    expect((await bookingRow(b.id)).version).toBe(2);

    // Refund after cancellation is allowed.
    const refund = await ctx.app.inject(
      signedInbound(s.endpoint.id, {
        event_id: eventId(),
        type: 'booking.status_changed',
        booking_id: b.id,
        payment_status: 'refunded',
        occurred_at: occurred_at(),
      }),
    );
    expect(refund.json()).toMatchObject({
      result: 'applied',
      status: 'cancelled',
      payment_status: 'refunded',
    });
  });

  it('finds bookings by external_ref; status + payment change; same state → noop without event', async () => {
    const s = await setupIntegration(ctx);
    const b = await makeBooking(ctx.db, s.business, s.hall.id, {
      externalRef: `deal-${n}`,
      status: 'pending',
    });
    const change = {
      type: 'booking.status_changed',
      external_ref: b.external_ref,
      status: 'confirmed',
      payment_status: 'paid',
      occurred_at: occurred_at(),
    };
    const r = await ctx.app.inject(signedInbound(s.endpoint.id, { event_id: eventId(), ...change }));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      result: 'applied',
      booking_id: b.id,
      status: 'confirmed',
      payment_status: 'paid',
    });
    // Status + payment of one inbound event = ONE change: one version bump, one outbound event with both previous values.
    const external = (await eventsFor(b.id)).filter((e) => e.source === 'external');
    expect(external).toHaveLength(1);
    expect((external[0]!.payload as { previous: object }).previous).toEqual({
      status: 'pending',
      payment_status: 'unpaid',
    });
    expect((await bookingRow(b.id)).version).toBe(2);
    const before = (await eventsFor(b.id)).length;
    const noop = await ctx.app.inject(signedInbound(s.endpoint.id, { event_id: eventId(), ...change }));
    expect(noop.json().result).toBe('noop');
    expect((await eventsFor(b.id)).length).toBe(before);
    const evs = await eventsFor(b.id);
    expect(evs.slice(1).every((e) => e.source === 'external' && e.type === 'booking.updated')).toBe(true);
  });

  it('admin can see the inbound log', async () => {
    const s = await setupIntegration(ctx);
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const id = eventId();
    await ctx.app.inject(
      signedInbound(s.endpoint.id, {
        event_id: id,
        type: 'booking.cancelled',
        booking_id: b.id,
        occurred_at: occurred_at(),
      }),
    );
    const res = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.inboundEvents(s.business.id),
      headers: s.owner.headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().items[0]).toMatchObject({
      event_id: id,
      endpoint_id: s.endpoint.id,
      booking_id: b.id,
      result_status: 200,
      result_body: { result: 'applied' },
      payload: { event_id: id, type: 'booking.cancelled' },
      duplicate_count: 0,
      last_duplicate_at: null,
    });
    const other = await setupIntegration(ctx);
    const foreign = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.inboundEvents(s.business.id),
      headers: other.owner.headers,
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('uses the secret as rotated: old secret stops working immediately', async () => {
    const s = await setupIntegration(ctx);
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const rotated = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.endpointRotateSecret(s.business.id, s.endpoint.id),
      headers: s.owner.headers,
    });
    const newSecret = rotated.json().secret as string;
    expect(newSecret).not.toBe(SECRET);
    const body = {
      event_id: eventId(),
      type: 'booking.cancelled',
      booking_id: b.id,
      occurred_at: occurred_at(),
    };
    expect((await ctx.app.inject(signedInbound(s.endpoint.id, body))).statusCode).toBe(401);
    expect((await ctx.app.inject(signedInbound(s.endpoint.id, body, { secret: newSecret }))).statusCode).toBe(
      200,
    );
  });
});
