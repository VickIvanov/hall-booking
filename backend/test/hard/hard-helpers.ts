/**
 * Shared helpers for the "hard" suites (races, tenant sweep, auth bypass, inbound, idempotency, pricing properties).
 * Every suite gets its own cloned database (test/db.ts) and an in-process app over a REAL Postgres pool large enough
 * for genuine parallelism (the default test pool of 5 would serialize most of a race).
 */
import { apiPaths } from '@hb/shared';
import { signRequest } from '@hb/shared/webhook-signature';
import { buildApp } from '../../src/app';
import { loadConfig } from '../../src/config';
import { createDb } from '../../src/db/index';
import pg from 'pg';
import { ADMIN_URL, createTestDatabase } from '../db';
import type { TestContext } from '../helpers';
import { createUser, type TestUser } from '../helpers';
import { keepSessionsAlive } from '../bookings-fixtures';

export async function createHardContext(poolMax = 40): Promise<TestContext> {
  const tdb = await createTestDatabase();
  await tdb.db.destroy();
  const db = createDb(tdb.url, { max: poolMax });
  const config = loadConfig(
    { ...process.env, NODE_ENV: 'test' },
    { LOG_LEVEL: 'silent', DATABASE_URL: tdb.url },
  );
  const clock = {
    current: null as Date | null,
    now() {
      return this.current ? new Date(this.current) : new Date();
    },
  };
  const app = await buildApp({ config, db, clock });
  return {
    app,
    db,
    config,
    clock,
    async close() {
      await app.close();
      await db.destroy();
      const admin = new pg.Client({ connectionString: ADMIN_URL });
      await admin.connect();
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${tdb.name}" WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    },
  };
}

/** Moscow local wall clock → UTC ISO. */
export const msk = (date: string, hm: string) => new Date(`${date}T${hm}:00+03:00`).toISOString();
export const hm = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** "Now" for hard suites: Monday 2030-01-07 00:00 MSK. */
export const NOW = new Date(msk('2030-01-07', '00:00'));
export const NOW_SEC = Math.floor(NOW.getTime() / 1000);

type Inject = TestContext['app']['inject'];
export type Res = Awaited<ReturnType<Inject>>;

let seq = 0;
const uniq = () => `${process.pid}-${Date.now().toString(36)}-${++seq}`;

export interface World {
  owner: TestUser;
  business: { id: string; slug: string; name: string; timezone: string };
  locationId: string;
  halls: { id: string; name: string }[];
}

/** Creates a business through the public API exactly like the onboarding wizard does. */
export async function createWorld(
  ctx: TestContext,
  opts: {
    halls?: number;
    timezone?: string;
    hours?: { weekday: number; opens_at: string; closes_at: string }[];
    hall?: Record<string, unknown>;
  } = {},
): Promise<World> {
  const owner = await createUser(ctx.db);
  await keepSessionsAlive(ctx.db);
  const slug = `hard-${uniq()}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const bRes = await ctx.app.inject({
    method: 'POST',
    url: apiPaths.businesses,
    headers: owner.headers,
    payload: { name: `Студия ${slug}`, slug, timezone: opts.timezone ?? 'Europe/Moscow' },
  });
  if (bRes.statusCode !== 201) throw new Error(`create business: ${bRes.statusCode} ${bRes.body}`);
  const bj = bRes.json();
  const business = bj.business ?? bj;
  const hours =
    opts.hours ??
    [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: '08:00', closes_at: '23:00' }));
  const halls: World['halls'] = [];
  for (let i = 0; i < (opts.halls ?? 2); i += 1) {
    const h = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.halls(business.id),
      headers: owner.headers,
      payload: {
        name: `Зал ${i + 1}`,
        base_price_per_hour: 100000,
        min_duration_min: 60,
        slot_step_min: 30,
        working_hours: hours,
        ...opts.hall,
      },
    });
    if (h.statusCode !== 201) throw new Error(`create hall: ${h.statusCode} ${h.body}`);
    halls.push(h.json());
  }
  const locs = await ctx.app.inject({
    method: 'GET',
    url: apiPaths.locations(business.id),
    headers: owner.headers,
  });
  return {
    owner,
    business: { id: business.id, slug: business.slug, name: business.name, timezone: business.timezone },
    locationId: locs.json().items[0].id,
    halls,
  };
}

export function bookingPayload(hallId: string, date: string, from: string, to: string, extra: object = {}) {
  return {
    hall_id: hallId,
    starts_at: msk(date, from),
    ends_at: msk(date, to),
    client_name: 'Клиент',
    client_phone: '+79990001122',
    ...extra,
  };
}

export async function adminCreate(ctx: TestContext, w: World, body: object): Promise<Res> {
  return ctx.app.inject({
    method: 'POST',
    url: apiPaths.bookings(w.business.id),
    headers: w.owner.headers,
    payload: body,
  });
}

export async function createApiKey(ctx: TestContext, w: World): Promise<string> {
  const r = await ctx.app.inject({
    method: 'POST',
    url: apiPaths.apiKeys(w.business.id),
    headers: w.owner.headers,
    payload: { name: 'CRM' },
  });
  if (r.statusCode !== 201) throw new Error(`api key: ${r.statusCode} ${r.body}`);
  return r.json().key as string;
}

export async function createEndpoint(ctx: TestContext, w: World): Promise<{ id: string; secret: string }> {
  const r = await ctx.app.inject({
    method: 'POST',
    url: apiPaths.endpoints(w.business.id),
    headers: w.owner.headers,
    payload: { name: 'CRM', url: 'http://crm.invalid/hook' },
  });
  if (r.statusCode !== 201) throw new Error(`endpoint: ${r.statusCode} ${r.body}`);
  return { id: r.json().id, secret: r.json().secret };
}

/** Signed inbound request (timestamp defaults to the pinned NOW). */
export function inbound(
  endpoint: { id: string; secret: string },
  body: Record<string, unknown>,
  opts: { secret?: string; nowSec?: number; raw?: string } = {},
) {
  const rawBody = opts.raw ?? JSON.stringify(body);
  const headers = signRequest({
    secret: opts.secret ?? endpoint.secret,
    id: String(body.event_id ?? 'x'),
    event: String(body.type ?? 'x'),
    rawBody,
    nowSec: opts.nowSec ?? NOW_SEC,
  });
  return {
    method: 'POST' as const,
    url: apiPaths.inbound(endpoint.id),
    headers: { ...headers } as Record<string, string>,
    payload: rawBody,
  };
}

/** All live (non-cancelled) bookings of the halls that overlap each other — must always be empty. */
export async function overlappingPairs(ctx: TestContext, hallIds: string[]) {
  const rows = await ctx.db
    .selectFrom('bookings')
    .select(['id', 'hall_id', 'starts_at', 'ends_at'])
    .where('hall_id', 'in', hallIds)
    .where('status', '<>', 'cancelled')
    .execute();
  const pairs: [string, string][] = [];
  for (let i = 0; i < rows.length; i += 1)
    for (let j = i + 1; j < rows.length; j += 1) {
      const a = rows[i]!;
      const b = rows[j]!;
      if (a.hall_id === b.hall_id && a.starts_at < b.ends_at && b.starts_at < a.ends_at)
        pairs.push([a.id, b.id]);
    }
  return pairs;
}

export function errCode(r: Res): string | undefined {
  try {
    return r.json()?.error?.code;
  } catch {
    return undefined;
  }
}

/** Deterministic PRNG (mulberry32) so property-test failures are reproducible from the printed seed. */
export function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
    bool: (p = 0.5) => next() < p,
  };
}
