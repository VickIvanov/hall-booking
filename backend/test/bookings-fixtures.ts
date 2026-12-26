/** Fixtures shared by the bookings test files. Business timezone in tests: Europe/Moscow (UTC+3, no DST). */
import { apiPaths } from '@hb/shared';
import type { Db } from '../src/db/index';
import type { TestContext } from './helpers';
import { createBusiness, createHall, createUser } from './helpers';

/** Local Moscow wall-clock → UTC ISO with Z, e.g. msk('2030-01-08', '10:00') → '2030-01-08T07:00:00.000Z'. */
export const msk = (date: string, hm: string) => new Date(`${date}T${hm}:00+03:00`).toISOString();

/** "Now" for most tests: 2030-01-07 (Monday) 00:00 Moscow. Bookings on 2030-01-08 (Tuesday) are in the future. */
export const NOW = new Date(msk('2030-01-07', '00:00'));
export const DAY = '2030-01-08';

export async function setupBusiness(
  ctx: TestContext,
  opts: { cancel_policy_hours?: number; timezone?: string } = {},
) {
  const owner = await createUser(ctx.db);
  const { business, location } = await createBusiness(ctx.db, owner.user.id, opts);
  const hall = await createHall(ctx.db, business, location, {
    name: 'Большой зал',
    base_price_per_hour: 100000,
  });
  await keepSessionsAlive(ctx.db);
  return { owner, business, location, hall };
}

export function bookingBody(hallId: string, date: string, from: string, to: string, extra: object = {}) {
  return {
    hall_id: hallId,
    starts_at: msk(date, from),
    ends_at: msk(date, to),
    client_name: 'Анна',
    client_phone: '8 (999) 000-11-22',
    ...extra,
  };
}

export async function adminCreate(
  ctx: TestContext,
  headers: Record<string, string>,
  businessId: string,
  body: object,
) {
  return ctx.app.inject({ method: 'POST', url: apiPaths.bookings(businessId), headers, payload: body });
}

/**
 * Sessions created by createUser() expire 30 days after the REAL now, while these tests pin the app clock to 2030.
 * Call after creating users so their tokens stay valid under the pinned clock.
 */
export async function keepSessionsAlive(db: Db) {
  await db
    .updateTable('sessions')
    .set({ expires_at: new Date('2100-01-01T00:00:00Z') })
    .execute();
}

export async function outboxFor(db: Db, bookingId: string) {
  return db
    .selectFrom('outbox_events')
    .selectAll()
    .where('aggregate_id', '=', bookingId)
    .orderBy('seq')
    .execute();
}
