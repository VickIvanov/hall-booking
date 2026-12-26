/**
 * Integration-test helpers. Typical file:
 *
 *   let ctx: TestContext;
 *   beforeAll(async () => { ctx = await createTestContext(); });
 *   afterAll(async () => { await ctx.close(); });
 *   it('...', async () => {
 *     const owner = await createUser(ctx.db);
 *     const { business } = await createBusiness(ctx.db, owner.user.id);
 *     const res = await ctx.app.inject({ method: 'GET', url: apiPaths.halls(business.id), headers: owner.headers });
 *   });
 */
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { loadConfig, type Config } from '../src/config';
import type { Db } from '../src/db/index';
import type { Business, Hall, Location, User } from '../src/db/types';
import { createSession } from '../src/lib/sessions';
import type { Clock } from '../src/types/fastify';
import { createTestDatabase } from './db';

export interface TestContext {
  app: FastifyInstance;
  db: Db;
  config: Config;
  /** Mutable clock used by the app: set ctx.clock.current = new Date(...) to pin "now". null = real time. */
  clock: Clock & { current: Date | null };
  close(): Promise<void>;
}

export async function createTestContext(overrides: Partial<Config> = {}): Promise<TestContext> {
  const tdb = await createTestDatabase();
  const config = loadConfig(
    { ...process.env, NODE_ENV: 'test' },
    { LOG_LEVEL: 'silent', DATABASE_URL: tdb.url, ...overrides },
  );
  const clock = {
    current: null as Date | null,
    now() {
      return this.current ? new Date(this.current) : new Date();
    },
  };
  const app = await buildApp({ config, db: tdb.db, clock });
  return {
    app,
    db: tdb.db,
    config,
    clock,
    async close() {
      await app.close();
      await tdb.drop();
    },
  };
}

let phoneCounter = 0;
/** Unique E.164 phone per call within a process. */
export function uniquePhone(): string {
  phoneCounter += 1;
  const tail = String((process.pid % 1000) * 100000 + phoneCounter).padStart(8, '0');
  return `+7999${tail}`;
}

export interface TestUser {
  user: User;
  token: string;
  /** { authorization: 'Bearer <token>' } — spread into inject headers. */
  headers: { authorization: string };
}

export async function createUser(
  db: Db,
  opts: { phone?: string; name?: string | null } = {},
): Promise<TestUser> {
  const user = await db
    .insertInto('users')
    .values({
      phone: opts.phone ?? uniquePhone(),
      name: opts.name === undefined ? 'Тестовый пользователь' : opts.name,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const { token } = await createSession(db, user.id, 30);
  return { user, token, headers: { authorization: `Bearer ${token}` } };
}

let slugCounter = 0;
export async function createBusiness(
  db: Db,
  ownerId: string,
  opts: { name?: string; slug?: string; timezone?: string; cancel_policy_hours?: number } = {},
): Promise<{ business: Business; location: Location }> {
  slugCounter += 1;
  const business = await db
    .insertInto('businesses')
    .values({
      name: opts.name ?? 'Тестовая студия',
      slug: opts.slug ?? `test-${process.pid}-${slugCounter}`,
      timezone: opts.timezone ?? 'Europe/Moscow',
      cancel_policy_hours: opts.cancel_policy_hours ?? 0,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await db
    .insertInto('business_members')
    .values({ business_id: business.id, user_id: ownerId, role: 'owner' })
    .execute();
  const location = await db
    .insertInto('locations')
    .values({ business_id: business.id, name: 'Основная локация' })
    .returningAll()
    .executeTakeFirstOrThrow();
  return { business, location };
}

/** Hall open every day 09:00–23:00 by default (local time of the business). */
export async function createHall(
  db: Db,
  business: { id: string },
  location: { id: string },
  opts: {
    name?: string;
    base_price_per_hour?: number;
    min_duration_min?: number;
    slot_step_min?: number;
    is_active?: boolean;
    hours?: { weekday: number; opens_at: string; closes_at: string }[];
  } = {},
): Promise<Hall> {
  const hall = await db
    .insertInto('halls')
    .values({
      business_id: business.id,
      location_id: location.id,
      name: opts.name ?? 'Зал',
      base_price_per_hour: opts.base_price_per_hour ?? 100000,
      min_duration_min: opts.min_duration_min ?? 60,
      slot_step_min: opts.slot_step_min ?? 30,
      is_active: opts.is_active ?? true,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const hours =
    opts.hours ??
    [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: '09:00', closes_at: '23:00' }));
  if (hours.length) {
    await db
      .insertInto('hall_working_hours')
      .values(hours.map((h) => ({ hall_id: hall.id, ...h })))
      .execute();
  }
  return hall;
}
