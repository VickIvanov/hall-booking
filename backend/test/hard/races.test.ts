/**
 * Race conditions against a real Postgres with a 40-connection pool: whatever the interleaving, the calendar never
 * holds two live bookings of one hall that overlap, every refusal is a correct one, and each successful write leaves
 * exactly one outbox event.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { apiPaths } from '@hb/shared';
import type { TestContext } from '../helpers';
import { createUser } from '../helpers';
import { keepSessionsAlive } from '../bookings-fixtures';
import { updateBooking } from '../../src/modules/bookings/service';
import {
  adminCreate,
  bookingPayload,
  createApiKey,
  createEndpoint,
  createHardContext,
  createWorld,
  errCode,
  hm,
  inbound,
  msk,
  NOW,
  overlappingPairs,
  prng,
  type Res,
  type World,
} from './hard-helpers';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createHardContext(40);
  ctx.clock.current = NOW;
});
afterAll(async () => {
  await ctx?.close();
});

const DAY = '2030-01-08';

async function outboxCount(bookingId: string) {
  const r = await ctx.db
    .selectFrom('outbox_events')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('aggregate_id', '=', bookingId)
    .executeTakeFirstOrThrow();
  return r.n;
}

async function getBooking(w: World, id: string) {
  const r = await ctx.app.inject({
    method: 'GET',
    url: apiPaths.booking(w.business.id, id),
    headers: w.owner.headers,
  });
  expect(r.statusCode).toBe(200);
  return r.json();
}

describe('parallel creates', () => {
  it('50 parallel random creates over 2 halls: no overlaps, every 409 is a real conflict with a winner', async () => {
    const w = await createWorld(ctx, { halls: 2 });
    const rnd = prng(20300108);
    const reqs = Array.from({ length: 50 }, () => {
      const hall = rnd.pick(w.halls);
      const startMin = 8 * 60 + rnd.int(0, 24) * 30; // 08:00 .. 20:00
      const dur = rnd.int(2, 6) * 30; // 60..180 min
      return { hallId: hall.id, from: startMin, to: Math.min(startMin + dur, 23 * 60) };
    });
    const results = await Promise.all(
      reqs.map((q) => adminCreate(ctx, w, bookingPayload(q.hallId, DAY, hm(q.from), hm(q.to)))),
    );
    for (const r of results) {
      expect([201, 409]).toContain(r.statusCode);
      if (r.statusCode === 409) expect(errCode(r)).toBe('SLOT_TAKEN');
    }
    expect(
      await overlappingPairs(
        ctx,
        w.halls.map((h) => h.id),
      ),
    ).toEqual([]);

    const winners = reqs.filter((_, i) => results[i]!.statusCode === 201);
    expect(winners.length).toBeGreaterThan(0);
    const stored = await ctx.db
      .selectFrom('bookings')
      .select('id')
      .where('business_id', '=', w.business.id)
      .execute();
    expect(stored).toHaveLength(winners.length);
    // A refusal is only correct if some winner actually occupies an overlapping interval of the same hall.
    reqs.forEach((q, i) => {
      if (results[i]!.statusCode !== 409) return;
      const blocker = winners.find((wq) => wq.hallId === q.hallId && wq.from < q.to && q.from < wq.to);
      expect(blocker, `request ${i} ${hm(q.from)}-${hm(q.to)} refused while free`).toBeDefined();
    });
    // Failed transactions leave no outbox events; each winner has exactly one booking.created.
    const events = await ctx.db
      .selectFrom('outbox_events')
      .select(['aggregate_id', 'type'])
      .where('business_id', '=', w.business.id)
      .execute();
    expect(events).toHaveLength(winners.length);
    expect(new Set(events.map((e) => e.aggregate_id)).size).toBe(winners.length);
    expect(events.every((e) => e.type === 'booking.created')).toBe(true);
  });

  it('50 parallel creates of the identical slot through admin, client and external API → exactly one wins', async () => {
    const w = await createWorld(ctx, { halls: 1 });
    const key = await createApiKey(ctx, w);
    const clients = await Promise.all(Array.from({ length: 15 }, () => createUser(ctx.db)));
    await keepSessionsAlive(ctx.db);
    const body = bookingPayload(w.halls[0]!.id, DAY, '12:00', '14:00');
    const calls: Promise<Res>[] = [];
    for (let i = 0; i < 50; i += 1) {
      if (i % 3 === 0) calls.push(adminCreate(ctx, w, body));
      else if (i % 3 === 1)
        calls.push(
          ctx.app.inject({
            method: 'POST',
            url: apiPaths.publicBookings(w.business.slug),
            headers: clients[i % clients.length]!.headers,
            payload: {
              hall_id: body.hall_id,
              starts_at: body.starts_at,
              ends_at: body.ends_at,
              client_name: 'К',
            },
          }),
        );
      else
        calls.push(
          ctx.app.inject({
            method: 'POST',
            url: apiPaths.externalBookings,
            headers: { 'x-api-key': key },
            payload: body,
          }),
        );
    }
    const results = await Promise.all(calls);
    const ok = results.filter((r) => r.statusCode === 201);
    expect(ok).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 201)) {
      expect(r.statusCode, r.body).toBe(409);
      expect(errCode(r)).toBe('SLOT_TAKEN');
    }
    const live = await ctx.db
      .selectFrom('bookings')
      .select('id')
      .where('hall_id', '=', w.halls[0]!.id)
      .where('status', '<>', 'cancelled')
      .execute();
    expect(live).toHaveLength(1);
  });
});

describe('parallel moves', () => {
  it('10 bookings moved concurrently into the same slot → exactly one moves, the others are untouched', async () => {
    const w = await createWorld(ctx, { halls: 2 });
    const [h1, h2] = w.halls;
    const created = [];
    for (let i = 0; i < 10; i += 1) {
      // distinct non-overlapping sources spread over both halls
      const hall = i % 2 === 0 ? h1! : h2!;
      const from = 8 * 60 + Math.floor(i / 2) * 120;
      const r = await adminCreate(ctx, w, bookingPayload(hall.id, DAY, hm(from), hm(from + 60)));
      expect(r.statusCode).toBe(201);
      created.push(r.json());
    }
    const target = { hall_id: h1!.id, starts_at: msk(DAY, '21:00'), ends_at: msk(DAY, '22:00') };
    const results = await Promise.all(
      created.map((b) =>
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.booking(w.business.id, b.id),
          headers: w.owner.headers,
          payload: { ...target, version: b.version },
        }),
      ),
    );
    const winners = results.filter((r) => r.statusCode === 200);
    expect(winners).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 200)) {
      expect(r.statusCode, r.body).toBe(409);
      expect(errCode(r)).toBe('SLOT_TAKEN');
    }
    expect(await overlappingPairs(ctx, [h1!.id, h2!.id])).toEqual([]);
    const winnerId = winners[0]!.json().id;
    for (const b of created) {
      const now = await getBooking(w, b.id);
      if (b.id === winnerId) {
        expect(now).toMatchObject({ ...target, version: b.version + 1 });
        expect(await outboxCount(b.id)).toBe(2); // created + updated
      } else {
        expect(now).toMatchObject({
          hall_id: b.hall_id,
          starts_at: b.starts_at,
          ends_at: b.ends_at,
          version: b.version,
        });
        expect(await outboxCount(b.id)).toBe(1); // only created
      }
    }
  });

  it('parallel creates and moves into one slot: at most one live booking ends up there', async () => {
    const w = await createWorld(ctx, { halls: 1 });
    const hall = w.halls[0]!;
    const sources = [];
    for (let i = 0; i < 6; i += 1) {
      const r = await adminCreate(
        ctx,
        w,
        bookingPayload(hall.id, DAY, hm(8 * 60 + i * 60), hm(9 * 60 + i * 60)),
      );
      expect(r.statusCode).toBe(201);
      sources.push(r.json());
    }
    const target = { starts_at: msk(DAY, '20:00'), ends_at: msk(DAY, '21:30') };
    const results = await Promise.all([
      ...sources.map((b) =>
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.booking(w.business.id, b.id),
          headers: w.owner.headers,
          payload: { ...target, version: b.version },
        }),
      ),
      ...Array.from({ length: 6 }, () =>
        adminCreate(ctx, w, { ...bookingPayload(hall.id, DAY, '20:30', '21:30') }),
      ),
    ]);
    const ok = results.filter((r) => r.statusCode === 200 || r.statusCode === 201);
    expect(ok).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode >= 300)) {
      expect(r.statusCode, r.body).toBe(409);
      expect(errCode(r)).toBe('SLOT_TAKEN');
    }
    expect(await overlappingPairs(ctx, [hall.id])).toEqual([]);
  });
});

describe('parallel cancel + move of the same booking', () => {
  it('with the same version: exactly one wins, the other gets 409 VERSION_CONFLICT (20 rounds)', async () => {
    const w = await createWorld(ctx, { halls: 1 });
    const hall = w.halls[0]!;
    for (let round = 0; round < 20; round += 1) {
      const date = `2030-02-${String(round + 1).padStart(2, '0')}`;
      const c = await adminCreate(ctx, w, bookingPayload(hall.id, date, '10:00', '11:00'));
      expect(c.statusCode).toBe(201);
      const b = c.json();
      const [mv, cn] = await Promise.all([
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.booking(w.business.id, b.id),
          headers: w.owner.headers,
          payload: { starts_at: msk(date, '15:00'), ends_at: msk(date, '16:00'), version: b.version },
        }),
        ctx.app.inject({
          method: 'POST',
          url: apiPaths.bookingCancel(w.business.id, b.id),
          headers: w.owner.headers,
          payload: { version: b.version, reason: 'race' },
        }),
      ]);
      const statuses = [mv.statusCode, cn.statusCode].sort();
      expect(statuses, `${mv.body} | ${cn.body}`).toEqual([200, 409]);
      const loser = mv.statusCode === 409 ? mv : cn;
      expect(errCode(loser)).toBe('VERSION_CONFLICT');
      const final = await getBooking(w, b.id);
      expect(final.version).toBe(b.version + 1);
      if (cn.statusCode === 200) {
        expect(final.status).toBe('cancelled');
        expect(final.starts_at).toBe(b.starts_at);
      } else {
        expect(final.status).toBe('confirmed');
        expect(final.starts_at).toBe(msk(date, '15:00'));
      }
      expect(await outboxCount(b.id)).toBe(2);
    }
  });

  it('without versions: cancel and move both apply in some order, never a 500 or a deadlock', async () => {
    const w = await createWorld(ctx, { halls: 1 });
    const hall = w.halls[0]!;
    for (let round = 0; round < 15; round += 1) {
      const date = `2030-03-${String(round + 1).padStart(2, '0')}`;
      const b = (await adminCreate(ctx, w, bookingPayload(hall.id, date, '10:00', '11:00'))).json();
      const [mv, cn] = await Promise.all([
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.booking(w.business.id, b.id),
          headers: { ...w.owner.headers, 'if-match': `"${b.version}"` },
          payload: { starts_at: msk(date, '15:00') },
        }),
        ctx.app.inject({
          method: 'POST',
          url: apiPaths.bookingCancel(w.business.id, b.id),
          headers: w.owner.headers,
          payload: {},
        }),
      ]);
      expect(cn.statusCode, cn.body).toBe(200);
      // move either went first (200) or saw a changed/cancelled booking
      expect([200, 409]).toContain(mv.statusCode);
      if (mv.statusCode === 409) expect(['VERSION_CONFLICT', 'INVALID_TRANSITION']).toContain(errCode(mv));
      const final = await getBooking(w, b.id);
      expect(final.status).toBe('cancelled');
      expect(await outboxCount(b.id)).toBe(mv.statusCode === 200 ? 3 : 2);
    }
  });

  it('cancel A and create B in A’s slot concurrently: never two live bookings', async () => {
    const w = await createWorld(ctx, { halls: 1 });
    const hall = w.halls[0]!;
    for (let round = 0; round < 15; round += 1) {
      const date = `2030-04-${String(round + 1).padStart(2, '0')}`;
      const a = (await adminCreate(ctx, w, bookingPayload(hall.id, date, '10:00', '12:00'))).json();
      const [cn, cr] = await Promise.all([
        ctx.app.inject({
          method: 'POST',
          url: apiPaths.bookingCancel(w.business.id, a.id),
          headers: w.owner.headers,
          payload: {},
        }),
        adminCreate(ctx, w, bookingPayload(hall.id, date, '11:00', '12:00')),
      ]);
      expect(cn.statusCode).toBe(200);
      expect([201, 409]).toContain(cr.statusCode);
      if (cr.statusCode === 409) expect(errCode(cr)).toBe('SLOT_TAKEN');
      expect(await overlappingPairs(ctx, [hall.id])).toEqual([]);
      // the slot is free after the cancel in any case
      const again = await adminCreate(ctx, w, bookingPayload(hall.id, date, '10:00', '11:00'));
      expect(again.statusCode, again.body).toBe(201);
    }
  });
});

describe('mixed writers on one booking (admin move, external API, inbound webhook, payment)', () => {
  it('never deadlocks: every response is a success or a precise 409, the final state is consistent', async () => {
    const w = await createWorld(ctx, { halls: 2 });
    const key = await createApiKey(ctx, w);
    const ep = await createEndpoint(ctx, w);
    const [h1, h2] = w.halls;
    for (let round = 0; round < 12; round += 1) {
      const date = `2030-05-${String(round + 1).padStart(2, '0')}`;
      const b = (
        await adminCreate(ctx, w, bookingPayload(h1!.id, date, '10:00', '11:00', { status: 'pending' }))
      ).json();
      const results = await Promise.all([
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.booking(w.business.id, b.id),
          headers: w.owner.headers,
          payload: {
            hall_id: h2!.id,
            starts_at: msk(date, '13:00'),
            ends_at: msk(date, '14:00'),
            version: b.version,
          },
        }),
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.externalBooking(b.id),
          headers: { 'x-api-key': key },
          payload: { comment: `ext ${round}`, payment_status: 'paid' },
        }),
        ctx.app.inject(
          inbound(ep, {
            event_id: `mix-${round}`,
            type: 'booking.status_changed',
            booking_id: b.id,
            status: 'confirmed',
            occurred_at: NOW.toISOString(),
          }),
        ),
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.bookingPaymentStatus(w.business.id, b.id),
          headers: w.owner.headers,
          payload: { payment_status: 'paid' },
        }),
      ]);
      const [move, ext, inb, pay] = results;
      expect(ext!.statusCode, `external: ${ext!.body}`).toBe(200);
      expect(inb!.statusCode, `inbound: ${inb!.body}`).toBe(200);
      expect(pay!.statusCode, `payment: ${pay!.body}`).toBe(200);
      expect([200, 409]).toContain(move!.statusCode);
      if (move!.statusCode === 409) expect(errCode(move!)).toBe('VERSION_CONFLICT');
      // A lock cycle would abort one of these transactions with 40P01 (→ 409 CONFLICT): the exact codes above prove
      // there was none, independent of how fast the runner is.
      for (const r of results) expect(r.statusCode >= 500 || errCode(r) === 'CONFLICT', r.body).toBe(false);

      const final = await getBooking(w, b.id);
      expect(final).toMatchObject({ status: 'confirmed', payment_status: 'paid', comment: `ext ${round}` });
      if (move!.statusCode === 200)
        expect(final).toMatchObject({ hall_id: h2!.id, starts_at: msk(date, '13:00') });
      else expect(final).toMatchObject({ hall_id: h1!.id, starts_at: msk(date, '10:00') });
      // every applied change bumped the version once and left exactly one outbox event
      expect(await outboxCount(b.id)).toBe(final.version);
    }
  });
});

describe('promo max_uses under contention', () => {
  it('20 parallel bookings with a 3-use promo → exactly 3 get it, the rest 422 PROMO_INVALID', async () => {
    const w = await createWorld(ctx, { halls: 1 });
    const p = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.promoCodes(w.business.id),
      headers: w.owner.headers,
      payload: { code: 'RACE3', percent: 50, max_uses: 3 },
    });
    expect(p.statusCode, p.body).toBe(201);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const date = `2030-06-${String(i + 1).padStart(2, '0')}`;
        return adminCreate(
          ctx,
          w,
          bookingPayload(w.halls[0]!.id, date, '10:00', '11:00', { promo_code: 'race3' }),
        );
      }),
    );
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(3);
    for (const r of results.filter((x) => x.statusCode !== 201)) {
      expect(r.statusCode).toBe(422);
      expect(errCode(r)).toBe('PROMO_INVALID');
    }
    const promo = await ctx.db
      .selectFrom('promo_codes')
      .select('used_count')
      .where('business_id', '=', w.business.id)
      .executeTakeFirstOrThrow();
    expect(promo.used_count).toBe(3);
    for (const r of results.filter((x) => x.statusCode === 201)) expect(r.json().total_price).toBe(50000);
  });
});

describe('duplicate delivery under contention', () => {
  it('20 parallel copies of one inbound cancel → one effect, 20 identical answers', async () => {
    const w = await createWorld(ctx, { halls: 1 });
    const ep = await createEndpoint(ctx, w);
    const b = (await adminCreate(ctx, w, bookingPayload(w.halls[0]!.id, DAY, '10:00', '11:00'))).json();
    const req = inbound(ep, {
      event_id: 'dup-cancel-1',
      type: 'booking.cancelled',
      booking_id: b.id,
      reason: 'CRM',
      occurred_at: NOW.toISOString(),
    });
    const results = await Promise.all(Array.from({ length: 20 }, () => ctx.app.inject(req)));
    for (const r of results) {
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toEqual(results[0]!.json());
    }
    expect(results[0]!.json()).toMatchObject({ result: 'applied', status: 'cancelled' });
    expect(results.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(19);
    const events = await ctx.db
      .selectFrom('outbox_events')
      .select(['type', 'source'])
      .where('aggregate_id', '=', b.id)
      .orderBy('seq')
      .execute();
    expect(events).toEqual([
      { type: 'booking.created', source: 'admin' },
      { type: 'booking.cancelled', source: 'external' },
    ]);
  });

  it('20 parallel external creates with one Idempotency-Key → one booking, no 5xx', async () => {
    const w = await createWorld(ctx, { halls: 1 });
    const key = await createApiKey(ctx, w);
    const body = bookingPayload(w.halls[0]!.id, DAY, '16:00', '17:00', { external_ref: 'crm-lead-1' });
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        ctx.app.inject({
          method: 'POST',
          url: apiPaths.externalBookings,
          headers: { 'x-api-key': key, 'idempotency-key': 'same-key-1' },
          payload: body,
        }),
      ),
    );
    const created = results.filter((r) => r.statusCode === 201);
    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(new Set(created.map((r) => r.json().id)).size).toBe(1);
    for (const r of results.filter((x) => x.statusCode !== 201)) {
      expect(r.statusCode, r.body).toBe(409);
      expect(errCode(r)).toBe('IDEMPOTENCY_IN_PROGRESS');
    }
    const rows = await ctx.db
      .selectFrom('bookings')
      .select('id')
      .where('business_id', '=', w.business.id)
      .execute();
    expect(rows).toHaveLength(1);
    // after the dust settles the key replays the one booking
    const replay = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.externalBookings,
      headers: { 'x-api-key': key, 'idempotency-key': 'same-key-1' },
      payload: body,
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json().id).toBe(rows[0]!.id);
  });
});

describe('series vs single bookings', () => {
  it('a weekly series and parallel single bookings on its dates never overlap; all-or-nothing is atomic', async () => {
    const w = await createWorld(ctx, { halls: 1 });
    const hall = w.halls[0]!;
    const dates = ['2030-07-01', '2030-07-08', '2030-07-15', '2030-07-22', '2030-07-29', '2030-08-05'];
    const [series, ...singles] = await Promise.all([
      ctx.app.inject({
        method: 'POST',
        url: apiPaths.series(w.business.id),
        headers: w.owner.headers,
        payload: {
          hall_id: hall.id,
          first_starts_at: msk(dates[0]!, '18:00'),
          duration_min: 120,
          count: dates.length,
          client_name: 'Группа',
          client_phone: '+79990002233',
          all_or_nothing: true,
        },
      }),
      ...dates.map((d) => adminCreate(ctx, w, bookingPayload(hall.id, d, '19:00', '20:00'))),
    ]);
    expect(await overlappingPairs(ctx, [hall.id])).toEqual([]);
    const seriesRows = await ctx.db
      .selectFrom('bookings')
      .select('id')
      .where('hall_id', '=', hall.id)
      .where('series_id', 'is not', null)
      .execute();
    if (series!.statusCode === 201) {
      expect(seriesRows).toHaveLength(dates.length);
      expect(singles.every((s) => s.statusCode === 409 && errCode(s) === 'SLOT_TAKEN')).toBe(true);
    } else {
      expect(series!.statusCode, series!.body).toBe(409);
      expect(seriesRows).toHaveLength(0); // all-or-nothing: nothing half-created
      expect(singles.some((s) => s.statusCode === 201)).toBe(true);
    }
  });
});

/** Resolves once some backend of this test database is waiting on a heavyweight / advisory lock. */
async function waitForLockWaiter(timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`.execute(ctx.db);
    if (rows[0]!.n > 0) return;
    if (Date.now() > until) throw new Error('no backend started waiting for a lock');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('regression: a booking moved to another hall while a version-less write waits for the lock', () => {
  it('payment-status / inbound status change / external PATCH wait and then apply (no spurious VERSION_CONFLICT)', async () => {
    const w = await createWorld(ctx, { halls: 2 });
    const key = await createApiKey(ctx, w);
    const ep = await createEndpoint(ctx, w);
    const [h1, h2] = w.halls;
    const writers = [
      (id: string) =>
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.bookingPaymentStatus(w.business.id, id),
          headers: w.owner.headers,
          payload: { payment_status: 'paid' },
        }),
      (id: string) =>
        ctx.app.inject(
          inbound(ep, {
            event_id: `moved-${id}`,
            type: 'booking.status_changed',
            booking_id: id,
            status: 'confirmed',
            occurred_at: NOW.toISOString(),
          }),
        ),
      (id: string) =>
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.externalBooking(id),
          headers: { 'x-api-key': key },
          payload: { comment: 'from CRM' },
        }),
    ];
    for (const [i, write] of writers.entries()) {
      const date = `2030-08-${String(i + 1).padStart(2, '0')}`;
      const b = (
        await adminCreate(ctx, w, bookingPayload(h1!.id, date, '10:00', '11:00', { status: 'pending' }))
      ).json();
      // An admin move to hall 2 holds the hall locks and the row lock while the other writer arrives.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let entered!: () => void;
      const inside = new Promise<void>((r) => (entered = r));
      const mover = ctx.db.transaction().execute(async (trx) => {
        await updateBooking(trx, {
          business: { id: w.business.id, timezone: 'Europe/Moscow' },
          bookingId: b.id,
          expectedVersion: b.version,
          patch: { hall_id: h2!.id },
          source: 'admin',
          now: NOW,
        });
        entered();
        await gate;
      });
      await inside;
      const pending = write(b.id);
      // Deterministic ordering: proceed once the writer is actually blocked on a lock held by the mover.
      await waitForLockWaiter();
      release();
      await mover;
      const r = await pending;
      expect(r.statusCode, `writer ${i}: ${r.body}`).toBe(200);
      const final = await getBooking(w, b.id);
      expect(final.hall_id).toBe(h2!.id);
      expect(final.version).toBe(b.version + 2);
    }
  });
});
