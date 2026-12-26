import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { createTestContext, type TestContext } from './helpers';
import { adminCreate, bookingBody, DAY, keepSessionsAlive, NOW, setupBusiness } from './bookings-fixtures';
import { createUser } from './helpers';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
  ctx.clock.current = NOW;
});
afterAll(async () => {
  await ctx?.close();
});

describe('concurrency (DB exclusion constraint is the arbiter)', () => {
  it('30 parallel admin creates of the same slot → exactly one 201, the rest 409 SLOT_TAKEN', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        adminCreate(ctx, owner.headers, business.id, {
          ...bookingBody(hall.id, DAY, '10:00', '12:00'),
          client_name: `Клиент ${i}`,
        }),
      ),
    );
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(29);
    expect(
      results.filter((r) => r.statusCode === 409).every((r) => r.json().error.code === 'SLOT_TAKEN'),
    ).toBe(true);
    const rows = await ctx.db.selectFrom('bookings').select('id').where('hall_id', '=', hall.id).execute();
    expect(rows).toHaveLength(1);
    // failed transactions left no outbox events behind
    const events = await ctx.db
      .selectFrom('outbox_events')
      .select('aggregate_id')
      .where('business_id', '=', business.id)
      .execute();
    expect(events).toEqual([{ aggregate_id: rows[0]!.id }]);
  });

  it('30 parallel client bookings with partially overlapping slots never double-book', async () => {
    const { business, hall } = await setupBusiness(ctx);
    const users = await Promise.all(Array.from({ length: 30 }, () => createUser(ctx.db)));
    await keepSessionsAlive(ctx.db);
    // start times 10:00, 10:30, 11:00 ... each 1h long — neighbours overlap by 30 min
    const results = await Promise.all(
      users.map((u, i) => {
        const startMin = 10 * 60 + (i % 10) * 30;
        const hm = (m: number) =>
          `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        const b = bookingBody(hall.id, DAY, hm(startMin), hm(startMin + 60));
        return ctx.app.inject({
          method: 'POST',
          url: apiPaths.publicBookings(business.slug),
          headers: u.headers,
          payload: { hall_id: b.hall_id, starts_at: b.starts_at, ends_at: b.ends_at },
        });
      }),
    );
    expect(results.every((r) => r.statusCode === 201 || r.statusCode === 409)).toBe(true);
    const rows = await ctx.db
      .selectFrom('bookings')
      .select(['starts_at', 'ends_at'])
      .where('hall_id', '=', hall.id)
      .orderBy('starts_at')
      .execute();
    expect(rows.length).toBe(results.filter((r) => r.statusCode === 201).length);
    // Which requests win depends on arrival order: the 10 candidate slots form a path (each overlaps only its
    // neighbours), so the winners are a *maximal* non-overlapping set — between ⌈10/3⌉ = 4 and 5 bookings.
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(rows.length).toBeLessThanOrEqual(5);
    for (let i = 1; i < rows.length; i++) expect(rows[i]!.starts_at >= rows[i - 1]!.ends_at).toBe(true);
    // Maximal: every rejected candidate overlaps some accepted booking (no request was refused needlessly).
    const accepted = rows.map((r) => [r.starts_at.getTime(), r.ends_at.getTime()] as const);
    for (const r of results.filter((x) => x.statusCode === 409)) {
      expect(r.json().error.code).toBe('SLOT_TAKEN');
    }
    for (let k = 0; k < 10; k++) {
      const start = Date.parse(bookingBody(hall.id, DAY, '10:00', '10:00').starts_at) + k * 30 * 60_000;
      const end = start + 60 * 60_000;
      expect(accepted.some(([s, e]) => s < end && start < e)).toBe(true);
    }
  });

  it('parallel moves of one booking with the same version → one wins, the other gets 409 VERSION_CONFLICT', async () => {
    const { owner, business, hall } = await setupBusiness(ctx);
    const b = (
      await adminCreate(ctx, owner.headers, business.id, bookingBody(hall.id, DAY, '10:00', '11:00'))
    ).json();
    const results = await Promise.all(
      ['13:00', '15:00'].map((hm) =>
        ctx.app.inject({
          method: 'PATCH',
          url: apiPaths.booking(business.id, b.id),
          headers: owner.headers,
          payload: { version: 1, starts_at: bookingBody(hall.id, DAY, hm, hm).starts_at },
        }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.statusCode === 409)!.json().error.code).toBe('VERSION_CONFLICT');
  });
});
