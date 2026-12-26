/**
 * Authentication bypass attempts: forged / revoked / expired / mis-typed credentials, credential confusion between
 * channels (session token vs API key vs webhook secret), OTP brute force and replay.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { sha256Hex } from '../../src/lib/crypto';
import type { TestContext } from '../helpers';
import { createUser } from '../helpers';
import { keepSessionsAlive } from '../bookings-fixtures';
import {
  adminCreate,
  bookingPayload,
  createApiKey,
  createEndpoint,
  createHardContext,
  createWorld,
  errCode,
  type World,
} from './hard-helpers';

let ctx: TestContext;
let w: World;
let apiKey: string;

beforeAll(async () => {
  ctx = await createHardContext(10);
  w = await createWorld(ctx, { halls: 1 });
  apiKey = await createApiKey(ctx, w);
});
afterAll(async () => {
  await ctx?.close();
});

let phoneSeq = 0;
const freshPhone = () =>
  `+7998${String(process.pid % 1000).padStart(3, '0')}${String(++phoneSeq).padStart(4, '0')}`;

async function login(phone: string, code = '0000') {
  await ctx.app.inject({ method: 'POST', url: apiPaths.otpRequest, payload: { phone } });
  return ctx.app.inject({ method: 'POST', url: apiPaths.otpVerify, payload: { phone, code } });
}

describe('session tokens', () => {
  const adminUrl = () => apiPaths.halls(w.business.id);

  it('rejects missing, malformed and forged Authorization headers on admin, client and auth routes', async () => {
    const token = w.owner.token;
    const bad: Record<string, string>[] = [
      {},
      { authorization: '' },
      { authorization: 'Bearer' },
      { authorization: 'Bearer ' },
      { authorization: `bearer ${token}` }, // scheme is case-sensitive in our parser — must not half-work
      { authorization: `Basic ${Buffer.from(`x:${token}`).toString('base64')}` },
      { authorization: `Token ${token}` },
      { authorization: `Bearer ${token}x` },
      { authorization: `Bearer ${token.slice(0, -1)}` },
      { authorization: `Bearer ${sha256Hex(token)}` }, // the stored hash is not a credential
      { authorization: `Bearer ${apiKey}` }, // API key is not a session
      { authorization: "Bearer ' OR '1'='1" },
      { authorization: `Bearer ${'a'.repeat(5000)}` },
      { 'x-api-key': token }, // session token is not an API key for admin routes
    ];
    for (const headers of bad) {
      for (const url of [adminUrl(), apiPaths.me, apiPaths.myBookings]) {
        const r = await ctx.app.inject({ method: 'GET', url, headers });
        expect(r.statusCode, `${url} ${JSON.stringify(headers).slice(0, 80)}: ${r.body}`).toBe(401);
        expect(errCode(r)).toBe('UNAUTHORIZED');
      }
    }
    // positive control
    const ok = await ctx.app.inject({ method: 'GET', url: adminUrl(), headers: w.owner.headers });
    expect(ok.statusCode).toBe(200);
  });

  it('a logged-out session is dead everywhere; other sessions of the user survive', async () => {
    const phone = freshPhone();
    const s1 = (await login(phone)).json().token as string;
    const s2 = (await login(phone)).json().token as string;
    const out = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.logout,
      headers: { authorization: `Bearer ${s1}` },
    });
    expect(out.statusCode).toBe(204);
    for (const url of [apiPaths.me, apiPaths.myBookings]) {
      expect(
        (await ctx.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${s1}` } })).statusCode,
      ).toBe(401);
    }
    const again = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.logout,
      headers: { authorization: `Bearer ${s1}` },
    });
    expect(again.statusCode).toBe(401);
    expect(
      (await ctx.app.inject({ method: 'GET', url: apiPaths.me, headers: { authorization: `Bearer ${s2}` } }))
        .statusCode,
    ).toBe(200);
  });

  it('an expired session is rejected', async () => {
    const u = await createUser(ctx.db);
    await ctx.db
      .updateTable('sessions')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('user_id', '=', u.user.id)
      .execute();
    expect((await ctx.app.inject({ method: 'GET', url: apiPaths.me, headers: u.headers })).statusCode).toBe(
      401,
    );
  });

  it('public booking requires a session; the booking is always owned by the session user, not by body fields', async () => {
    const anon = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(w.business.slug),
      payload: {
        hall_id: w.halls[0]!.id,
        starts_at: bookingPayload(w.halls[0]!.id, '2031-01-07', '10:00', '11:00').starts_at,
        ends_at: bookingPayload(w.halls[0]!.id, '2031-01-07', '10:00', '11:00').ends_at,
      },
    });
    expect(anon.statusCode).toBe(401);
    const client = await createUser(ctx.db, { name: 'Клиент' });
    const victim = await createUser(ctx.db);
    const b = bookingPayload(w.halls[0]!.id, '2031-01-07', '12:00', '13:00');
    const r = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.publicBookings(w.business.slug),
      headers: client.headers,
      // extra fields trying to book on behalf of someone else
      payload: {
        hall_id: b.hall_id,
        starts_at: b.starts_at,
        ends_at: b.ends_at,
        client_phone: victim.user.phone,
        client_user_id: victim.user.id,
        status: 'pending',
        total_price: 1,
      },
    });
    expect(r.statusCode, r.body).toBe(201);
    const row = await ctx.db
      .selectFrom('bookings')
      .selectAll()
      .where('id', '=', r.json().id)
      .executeTakeFirstOrThrow();
    expect(row.client_user_id).toBe(client.user.id);
    expect(row.client_phone).toBe(client.user.phone);
    expect(row.status).toBe('confirmed');
    expect(row.total_price).toBe(100000);
  });

  it('admin create ignores client-supplied price fields (price is always server-side)', async () => {
    const r = await adminCreate(ctx, w, {
      ...bookingPayload(w.halls[0]!.id, '2031-01-08', '10:00', '12:00'),
      total_price: 1,
      price_breakdown: { total: 1 },
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().total_price).toBe(200000);
  });
});

describe('OTP', () => {
  it('wrong code → 401; after 5 wrong guesses even the right code is refused until a new code is requested', async () => {
    const phone = freshPhone();
    await ctx.app.inject({ method: 'POST', url: apiPaths.otpRequest, payload: { phone } });
    for (let i = 0; i < 5; i += 1) {
      const r = await ctx.app.inject({
        method: 'POST',
        url: apiPaths.otpVerify,
        payload: { phone, code: '1234' },
      });
      expect(r.statusCode).toBe(401);
      expect(errCode(r)).toBe('OTP_INVALID');
    }
    const locked = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.otpVerify,
      payload: { phone, code: '0000' },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json()).not.toHaveProperty('token');
    const fresh = await login(phone);
    expect(fresh.statusCode).toBe(200);
  });

  it('parallel wrong guesses are all counted (no lost updates past the lockout)', async () => {
    const phone = freshPhone();
    await ctx.app.inject({ method: 'POST', url: apiPaths.otpRequest, payload: { phone } });
    const guesses = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        ctx.app.inject({
          method: 'POST',
          url: apiPaths.otpVerify,
          payload: { phone, code: String(1000 + i) },
        }),
      ),
    );
    expect(guesses.every((g) => g.statusCode === 401 || g.statusCode === 429)).toBe(true);
    const ch = await ctx.db
      .selectFrom('otp_challenges')
      .select('attempts')
      .where('phone', '=', phone)
      .executeTakeFirstOrThrow();
    expect(ch.attempts).toBe(5);
    const right = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.otpVerify,
      payload: { phone, code: '0000' },
    });
    expect(right.statusCode).toBe(429);
  });

  it('a code is single-use and bound to its phone; no code without a request', async () => {
    const phone = freshPhone();
    const first = await login(phone);
    expect(first.statusCode).toBe(200);
    const replay = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.otpVerify,
      payload: { phone, code: '0000' },
    });
    expect(replay.statusCode).toBe(401);
    const never = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.otpVerify,
      payload: { phone: freshPhone(), code: '0000' },
    });
    expect(never.statusCode).toBe(401);
  });

  it('concurrent verifies of one code open at most one session', async () => {
    const phone = freshPhone();
    await ctx.app.inject({ method: 'POST', url: apiPaths.otpRequest, payload: { phone } });
    const rs = await Promise.all(
      Array.from({ length: 6 }, () =>
        ctx.app.inject({ method: 'POST', url: apiPaths.otpVerify, payload: { phone, code: '0000' } }),
      ),
    );
    expect(rs.filter((r) => r.statusCode === 200)).toHaveLength(1);
    const users = await ctx.db.selectFrom('users').select('id').where('phone', '=', phone).execute();
    expect(users).toHaveLength(1);
  });

  it('phone spelling variants resolve to the same E.164 identity', async () => {
    const tail = String(Date.now()).slice(-7);
    const e164 = `+7997${tail}`;
    const a = (await login(e164)).json();
    const b = (await login(`8 (997) ${tail.slice(0, 3)}-${tail.slice(3, 5)}-${tail.slice(5)}`)).json();
    expect(b.user.id).toBe(a.user.id);
    expect(b.is_new_user).toBe(false);
  });

  it('per-phone code request cap → 429', async () => {
    const phone = freshPhone();
    const codes = [];
    for (let i = 0; i < 6; i += 1)
      codes.push(
        (await ctx.app.inject({ method: 'POST', url: apiPaths.otpRequest, payload: { phone } })).statusCode,
      );
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(codes[5]).toBe(429);
  });
});

describe('API keys and webhook secrets are separate credentials', () => {
  it('external API rejects missing / revoked / session / secret credentials', async () => {
    const ep = await createEndpoint(ctx, w);
    const keyRow = await ctx.db
      .selectFrom('api_keys')
      .select('id')
      .where('business_id', '=', w.business.id)
      .executeTakeFirstOrThrow();
    const cases: Record<string, string>[] = [
      {},
      { 'x-api-key': '' },
      { 'x-api-key': 'hbk_nope' },
      { 'x-api-key': ep.secret },
      { 'x-api-key': w.owner.token },
      { authorization: `Bearer ${apiKey}` },
      { authorization: `Bearer ${w.owner.token}` },
      { 'x-api-key': sha256Hex(apiKey) },
    ];
    for (const headers of cases) {
      const r = await ctx.app.inject({ method: 'GET', url: apiPaths.externalBookings, headers });
      expect(r.statusCode, JSON.stringify(headers)).toBe(401);
    }
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: apiPaths.externalBookings,
          headers: { 'x-api-key': apiKey },
        })
      ).statusCode,
    ).toBe(200);
    const rev = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.apiKeyRevoke(w.business.id, keyRow.id),
      headers: w.owner.headers,
    });
    expect(rev.statusCode).toBe(200);
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: apiPaths.externalBookings,
          headers: { 'x-api-key': apiKey },
        })
      ).statusCode,
    ).toBe(401);
    // a revoked key cannot replay a stored idempotent response either
    const post = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.externalBookings,
      headers: { 'x-api-key': apiKey, 'idempotency-key': 'k1' },
      payload: bookingPayload(w.halls[0]!.id, '2031-02-03', '10:00', '11:00'),
    });
    expect(post.statusCode).toBe(401);
  });

  it('webhook secrets are not readable without membership and never appear in list responses', async () => {
    const ep = await createEndpoint(ctx, w);
    const list = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.endpoints(w.business.id),
      headers: w.owner.headers,
    });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(ep.secret);
    const keys = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.apiKeys(w.business.id),
      headers: w.owner.headers,
    });
    expect(keys.body).not.toContain(apiKey);
    const other = await createUser(ctx.db);
    await keepSessionsAlive(ctx.db);
    const peek = await ctx.app.inject({
      method: 'GET',
      url: apiPaths.endpointSecret(w.business.id, ep.id),
      headers: other.headers,
    });
    expect(peek.statusCode).toBe(404);
    expect(peek.body).not.toContain(ep.secret);
  });
});
