/**
 * External REST API — regressions of review round 2: commit-safe change feed (cursor), API keys never stored in
 * rate-limit buckets, failed-auth throttling, version required for moves / status changes, Idempotency-Key with
 * If-Match and ETag replay.
 */
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { API_KEY_FAILURES_PER_MINUTE } from '../src/lib/limiters';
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

type Page = { items: { id: string; version: number }[]; next_cursor: string | null };

async function feed(h: Record<string, string>, query: Record<string, string>): Promise<Page> {
  const r = await ctx.app.inject({ method: 'GET', url: apiPaths.externalBookings, headers: h, query });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as Page;
}

/**
 * The feed only hands out writes older than the oldest transaction running anywhere in the cluster, and parallel
 * test files run transactions all the time: wait (briefly) until at least `min` items are visible.
 */
async function feedAtLeast(h: Record<string, string>, query: Record<string, string>, min: number) {
  for (let i = 0; ; i += 1) {
    const page = await feed(h, query);
    if (page.items.length >= min || i >= 100) return page;
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('change feed (updated_since → cursor)', () => {
  it('pages through a 12-occurrence series (one transaction) with limit=5: every booking once, then idle', async () => {
    const s = await withKey();
    const since = new Date(Date.now() - 60_000).toISOString();
    const series = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.series(s.business.id),
      headers: s.owner.headers,
      payload: {
        hall_id: s.hall.id,
        first_starts_at: nextSlot().start.toISOString(),
        duration_min: 60,
        count: 12,
        client_name: 'Регулярный',
        client_phone: '+79990002233',
      },
    });
    expect(series.statusCode, series.body).toBe(201);
    expect(series.json().created).toHaveLength(12);

    const seen: string[] = [];
    let page = await feedAtLeast(s.h, { updated_since: since, limit: '5' }, 5);
    for (let i = 0; i < 10 && page.items.length > 0; i += 1) {
      seen.push(...page.items.map((b) => b.id));
      expect(page.next_cursor).toMatch(/^\d+-\d+$/);
      page = await feedAtLeast(s.h, { cursor: page.next_cursor!, limit: '5' }, Math.min(5, 12 - seen.length));
    }
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
    // Idle poll: nothing new, the cursor stays usable.
    expect(page.items).toEqual([]);
    expect(page.next_cursor).toMatch(/^\d+-\d+$/);

    // A later change of one booking shows up after the cursor — once.
    const one = series.json().created[3] as { id: string; version: number };
    const pay = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(one.id),
      headers: s.h,
      payload: { payment_status: 'paid' },
    });
    expect(pay.statusCode).toBe(200);
    const after = await feedAtLeast(s.h, { cursor: page.next_cursor!, limit: '5' }, 1);
    expect(after.items.map((b) => b.id)).toEqual([one.id]);
    expect((await feed(s.h, { cursor: after.next_cursor!, limit: '5' })).items).toEqual([]);
  });

  it('a transaction that commits after a poll is still delivered (never lands behind the cursor)', async () => {
    const s = await withKey();
    const early = await makeBooking(ctx.db, s.business, s.hall.id);
    const late = await makeBooking(ctx.db, s.business, s.hall.id);
    const first = await feedAtLeast(s.h, { updated_since: new Date(Date.now() - 60_000).toISOString() }, 2);
    expect(first.items.map((b) => b.id)).toEqual([early.id, late.id]);
    const cursor = first.next_cursor!;

    // T1 starts first and writes `early`, but commits only after T2 committed and the consumer polled.
    const t1 = await ctx.db.connection().execute(async (conn) => {
      await sql`begin`.execute(conn);
      await sql`update bookings set comment = 'from slow tx' where id = ${early.id}`.execute(conn);
      await ctx.db.updateTable('bookings').set({ comment: 'fast' }).where('id', '=', late.id).execute();
      const during = await feed(s.h, { cursor });
      await sql`commit`.execute(conn);
      return during;
    });
    // While T1 was open, nothing past it was handed out (the fast commit waits behind it, nothing is skipped).
    expect(t1.items).toEqual([]);
    expect(t1.next_cursor).toBe(cursor);
    const afterCommit = await feedAtLeast(s.h, { cursor }, 2);
    expect(afterCommit.items.map((b) => b.id).sort()).toEqual([early.id, late.id].sort());
  });

  it('rejects a malformed cursor; plain listings have next_cursor null', async () => {
    const s = await withKey();
    const bad = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.externalBookings,
      headers: s.h,
      query: { cursor: 'abc' },
    });
    expect(bad.statusCode).toBe(400);
    expect((await feed(s.h, {})).next_cursor).toBeNull();
  });
});

describe('rate limiting of the external API', () => {
  it('stores no API key (or any header value) in rate_limits', async () => {
    const s = await withKey();
    for (let i = 0; i < 2; i += 1) {
      expect(
        (await ctx.app.inject({ method: 'GET', url: apiPaths.externalBookings, headers: s.h })).statusCode,
      ).toBe(200);
    }
    for (let i = 0; i < 3; i += 1) {
      const junk = await ctx.app.inject({
        method: 'GET',
        url: apiPaths.externalBookings,
        headers: { 'x-api-key': `hbk_${'z'.repeat(3000)}${i}` },
      });
      expect(junk.statusCode).toBe(401);
    }
    const rows = await ctx.db.selectFrom('rate_limits').select('key').execute();
    expect(rows.some((r) => r.key.includes('hbk_'))).toBe(false);
    expect(rows.some((r) => r.key.includes(s.key))).toBe(false);
    expect(Math.max(...rows.map((r) => r.key.length))).toBeLessThan(200);
    expect(rows.some((r) => r.key.endsWith(`key:${s.keyId}`))).toBe(true);
  });

  it('failed authentications are throttled per address; then even a valid key is refused', async () => {
    const s = await withKey();
    await ctx.db.deleteFrom('rate_limits').execute();
    for (let i = 0; i < API_KEY_FAILURES_PER_MINUTE; i += 1) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: apiPaths.externalBookings,
        headers: { 'x-api-key': `hbk_guess_${i}` },
      });
      expect(r.statusCode).toBe(401);
    }
    const next = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.externalBookings,
      headers: { 'x-api-key': 'hbk_guess_more' },
    });
    expect(next.statusCode).toBe(429);
    // A right guess cannot be told apart while the address is blocked.
    const valid = await ctx.app.inject({ method: 'GET', url: apiPaths.externalBookings, headers: s.h });
    expect(valid.statusCode).toBe(429);
    await ctx.db.deleteFrom('rate_limits').execute();
  });
});

describe('optimistic locking on external PATCH', () => {
  it('a move or status change without version → 400; payment / external_ref / comment alone are allowed', async () => {
    const s = await withKey();
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const later = new Date(b.starts_at.getTime() + 3_600_000).toISOString();
    for (const payload of [{ starts_at: later }, { hall_id: s.hall.id }, { status: 'cancelled' }]) {
      const r = await ctx.app.inject({
        method: 'PATCH',
        url: apiPaths.externalBooking(b.id),
        headers: s.h,
        payload,
      });
      expect(r.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const free = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: s.h,
      payload: { payment_status: 'paid', external_ref: 'deal-1', comment: 'из CRM' },
    });
    expect(free.statusCode).toBe(200);
    // A stale view cannot overwrite a newer admin move.
    const adminMove = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.booking(s.business.id, b.id),
      headers: s.owner.headers,
      payload: { version: free.json().version, starts_at: later },
    });
    expect(adminMove.statusCode, adminMove.body).toBe(200);
    const staleMove = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'if-match': `"${free.json().version}"` },
      payload: { starts_at: b.starts_at.toISOString() },
    });
    expect(staleMove.statusCode).toBe(409);
    expect(staleMove.json().error.code).toBe('VERSION_CONFLICT');
  });
});

describe('Idempotency-Key with If-Match', () => {
  it('a corrected If-Match under the same key is a different request (422); replays carry the ETag', async () => {
    const s = await withKey();
    const b = await makeBooking(ctx.db, s.business, s.hall.id);
    const later = new Date(b.starts_at.getTime() + 3_600_000).toISOString();
    const req = (ifMatch: string, key: string) => ({
      method: 'PATCH' as const,
      url: apiPaths.externalBooking(b.id),
      headers: { ...s.h, 'idempotency-key': key, 'if-match': ifMatch },
      payload: { starts_at: later },
    });
    const wrong = await ctx.app.inject(req('"7"', 'k-ifmatch-1'));
    expect(wrong.statusCode).toBe(409);
    const corrected = await ctx.app.inject(req('"1"', 'k-ifmatch-1'));
    expect(corrected.statusCode).toBe(422);
    expect(corrected.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const ok = await ctx.app.inject(req('"1"', 'k-ifmatch-2'));
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers.etag).toBe('"2"');
    const replay = await ctx.app.inject(req('"1"', 'k-ifmatch-2'));
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.headers.etag).toBe('"2"');
  });
});
