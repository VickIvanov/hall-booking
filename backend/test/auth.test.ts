import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { createBusiness, createTestContext, createUser, uniquePhone, type TestContext } from './helpers';
import { OTP_MAX_ATTEMPTS, OTP_MAX_REQUESTS, OTP_TTL_MS } from '../src/modules/auth/otp';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});

const requestOtp = (phone: string) =>
  ctx.app.inject({ method: 'POST', url: apiPaths.otpRequest, payload: { phone } });
const verifyOtp = (phone: string, code: string, name?: string) =>
  ctx.app.inject({
    method: 'POST',
    url: apiPaths.otpVerify,
    payload: { phone, code, ...(name && { name }) },
  });
const me = (token: string) =>
  ctx.app.inject({ method: 'GET', url: apiPaths.me, headers: { authorization: `Bearer ${token}` } });

async function login(phone: string, name?: string) {
  expect((await requestOtp(phone)).statusCode).toBe(200);
  const res = await verifyOtp(phone, '0000', name);
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe('OTP login', () => {
  it('request returns ok + demo code hint; verify with 0000 creates a user and a session', async () => {
    const phone = uniquePhone();
    const req = await requestOtp(phone);
    expect(req.statusCode).toBe(200);
    expect(req.json()).toEqual({ ok: true, dev_code_hint: '0000' });

    const res = await verifyOtp(phone, '0000', 'Анна');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.is_new_user).toBe(true);
    expect(body.user).toMatchObject({ phone, name: 'Анна' });
    expect(typeof body.token).toBe('string');
    expect(body.expires_at).toMatch(/Z$/);
    const days = (Date.parse(body.expires_at) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThanOrEqual(30.01);

    const session = await ctx.db
      .selectFrom('sessions')
      .selectAll()
      .where('user_id', '=', body.user.id)
      .execute();
    expect(session).toHaveLength(1);
    // only the hash is stored
    expect(session[0]!.token_hash).not.toBe(body.token);
    expect(session[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);

    const meRes = await me(body.token);
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json()).toEqual({ user: { id: body.user.id, phone, name: 'Анна' }, memberships: [] });
  });

  it('second login of the same phone reuses the user (is_new_user=false) and does not overwrite its name', async () => {
    const phone = uniquePhone();
    const first = await login(phone, 'Первое');
    const second = await login(phone, 'Второе');
    expect(second.is_new_user).toBe(false);
    expect(second.user.id).toBe(first.user.id);
    expect(second.user.name).toBe('Первое');
    expect(second.token).not.toBe(first.token);
  });

  it('fills a missing name on later login', async () => {
    const phone = uniquePhone();
    const first = await login(phone);
    expect(first.user.name).toBeNull();
    const second = await login(phone, 'Позже');
    expect(second.user.name).toBe('Позже');
  });

  it('normalizes human phone formats to one identity', async () => {
    const digits = `9${uniquePhone().slice(-9)}`; // RU mobile: 10 digits after +7
    const a = await login(
      `8 (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6, 8)}-${digits.slice(8)}`,
    );
    const b = await login(`+7 ${digits}`);
    expect(a.user.phone).toBe(`+7${digits}`);
    expect(b.user.id).toBe(a.user.id);
  });

  it('wrong code → 401 OTP_INVALID; code without a request → 401', async () => {
    const phone = uniquePhone();
    const none = await verifyOtp(phone, '0000');
    expect(none.statusCode).toBe(401);
    expect(none.json().error.code).toBe('OTP_INVALID');

    await requestOtp(phone);
    const wrong = await verifyOtp(phone, '1234');
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe('OTP_INVALID');
    // still usable after a single wrong guess
    expect((await verifyOtp(phone, '0000')).statusCode).toBe(200);
    const users = await ctx.db.selectFrom('users').select('id').where('phone', '=', phone).execute();
    expect(users).toHaveLength(1);
  });

  it('a code cannot be used twice', async () => {
    const phone = uniquePhone();
    await requestOtp(phone);
    expect((await verifyOtp(phone, '0000')).statusCode).toBe(200);
    const again = await verifyOtp(phone, '0000');
    expect(again.statusCode).toBe(401);
    expect(again.json().error.code).toBe('OTP_INVALID');
  });

  it('parallel verifications of one challenge yield exactly one session', async () => {
    const phone = uniquePhone();
    await requestOtp(phone);
    const results = await Promise.all([1, 2, 3, 4].map(() => verifyOtp(phone, '0000')));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401, 401, 401]);
  });

  it(`locks the challenge after ${OTP_MAX_ATTEMPTS} wrong attempts (even the right code → 429)`, async () => {
    const phone = uniquePhone();
    await requestOtp(phone);
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
      expect((await verifyOtp(phone, '9999')).statusCode).toBe(401);
    }
    const locked = await verifyOtp(phone, '0000');
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error.code).toBe('RATE_LIMITED');
    // a fresh code unlocks the phone
    await requestOtp(phone);
    expect((await verifyOtp(phone, '0000')).statusCode).toBe(200);
  });

  it('expired code → 401', async () => {
    const phone = uniquePhone();
    const t0 = new Date();
    ctx.clock.current = t0;
    try {
      await requestOtp(phone);
      ctx.clock.current = new Date(t0.getTime() + OTP_TTL_MS + 1000);
      const res = await verifyOtp(phone, '0000');
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('OTP_INVALID');
    } finally {
      ctx.clock.current = null;
    }
  });

  it(`caps unused codes per phone + client (${OTP_MAX_REQUESTS} per window) and says how long to wait`, async () => {
    const phone = uniquePhone();
    for (let i = 0; i < OTP_MAX_REQUESTS; i += 1) expect((await requestOtp(phone)).statusCode).toBe(200);
    const res = await requestOtp(phone);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('RATE_LIMITED');
    expect(res.json().error.message).toMatch(/Повторите через \d+ мин/);
    const wait = res.json().error.details.retry_after_sec;
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(600);
    expect(res.headers['retry-after']).toBe(String(wait));
    // other phones are unaffected
    expect((await requestOtp(uniquePhone())).statusCode).toBe(200);
  });

  it('repeated successful logins never lock an account (used codes do not count against the cap)', async () => {
    const phone = uniquePhone();
    for (let i = 0; i < OTP_MAX_REQUESTS + 3; i += 1) await login(phone);
  });

  it('an anonymous attacker cannot lock the owner out of their phone', async () => {
    const phone = uniquePhone();
    const attacker = { remoteAddress: '198.51.100.66' };
    const owner = { remoteAddress: '192.0.2.10' };
    const req = (from: object) =>
      ctx.app.inject({ method: 'POST', url: apiPaths.otpRequest, payload: { phone }, ...from });
    const verify = (from: object, code: string) =>
      ctx.app.inject({ method: 'POST', url: apiPaths.otpVerify, payload: { phone, code }, ...from });
    // The attacker exhausts every budget reachable from their address: codes, wrong guesses.
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < OTP_MAX_REQUESTS + 1; i += 1) await req(attacker);
      for (let i = 0; i < 6; i += 1) await verify(attacker, '9999');
    }
    expect((await req(attacker)).statusCode).toBe(429);
    expect((await verify(attacker, '0000')).statusCode).toBe(429);
    // The owner, from their own address, still gets a code and logs in.
    expect((await req(owner)).statusCode).toBe(200);
    const ok = await verify(owner, '0000');
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().token).toBeTruthy();
  });

  it('a spoofed X-Forwarded-For does not reset per-IP limits (TRUST_PROXY=false: the header is ignored)', async () => {
    const phone = uniquePhone();
    const codes: number[] = [];
    for (let i = 0; i < 13; i += 1) {
      const r = await ctx.app.inject({
        method: 'POST',
        url: apiPaths.otpVerify,
        payload: { phone, code: '0000' },
        headers: { 'x-forwarded-for': `1.2.3.${i}` },
      });
      codes.push(r.statusCode);
    }
    expect(codes.slice(-3)).toEqual([429, 429, 429]);
  });

  it('behind one trusted proxy (TRUST_PROXY=1) only the address the proxy saw counts, not client-supplied entries', async () => {
    const { buildApp } = await import('../src/app');
    const proxied = await buildApp({
      config: { ...ctx.config, TRUST_PROXY: '1' },
      db: ctx.db,
      clock: ctx.clock,
    });
    try {
      const phone = uniquePhone();
      const codes: number[] = [];
      for (let i = 0; i < 13; i += 1) {
        const r = await proxied.inject({
          method: 'POST',
          url: apiPaths.otpVerify,
          payload: { phone, code: '0000' },
          // the client sent "1.2.3.i"; nginx appended the peer it actually saw
          headers: { 'x-forwarded-for': `1.2.3.${i}, 203.0.113.9` },
        });
        codes.push(r.statusCode);
      }
      expect(codes.slice(-3)).toEqual([429, 429, 429]);
      // A different real client (as seen by the proxy) has its own bucket.
      const other = await proxied.inject({
        method: 'POST',
        url: apiPaths.otpVerify,
        payload: { phone, code: '0000' },
        headers: { 'x-forwarded-for': '203.0.113.10' },
      });
      expect(other.statusCode).toBe(401);
    } finally {
      await proxied.close();
    }
  });

  it('route rate limit on verify (per IP + phone) → 429 RATE_LIMITED', async () => {
    const phone = uniquePhone();
    const codes: number[] = [];
    for (let i = 0; i < 12; i += 1) codes.push((await verifyOtp(phone, '0000')).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes.at(-1)).toBe(429);
    const last = await verifyOtp(phone, '0000');
    expect(last.json().error.code).toBe('RATE_LIMITED');
  });

  it('validates input', async () => {
    const bad = await requestOtp('abc');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
    const badCode = await verifyOtp(uniquePhone(), 'abcd');
    expect(badCode.statusCode).toBe(400);
  });
});

describe('session endpoints', () => {
  it('GET /auth/me without or with a bad token → 401', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: apiPaths.me })).statusCode).toBe(401);
    const res = await me('garbage');
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
  });

  it('me lists memberships', async () => {
    const u = await createUser(ctx.db);
    const { business } = await createBusiness(ctx.db, u.user.id, { name: 'Студия' });
    const res = await me(u.token);
    expect(res.json().memberships).toEqual([
      { business_id: business.id, name: 'Студия', slug: business.slug, role: 'owner' },
    ]);
  });

  it('PATCH /auth/me updates the name', async () => {
    const u = await createUser(ctx.db, { name: null });
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.me,
      headers: u.headers,
      payload: { name: '  Мария  ' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.name).toBe('Мария');
    const empty = await ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.me,
      headers: u.headers,
      payload: { name: ' ' },
    });
    expect(empty.statusCode).toBe(400);
  });

  it('logout revokes only the current session', async () => {
    const phone = uniquePhone();
    const a = await login(phone);
    const b = await login(phone);
    const out = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.logout,
      headers: { authorization: `Bearer ${a.token}` },
      payload: {},
    });
    expect(out.statusCode).toBe(204);
    expect(out.body).toBe('');
    expect((await me(a.token)).statusCode).toBe(401);
    expect((await me(b.token)).statusCode).toBe(200);
    // logout without a session → 401
    expect((await ctx.app.inject({ method: 'POST', url: apiPaths.logout, payload: {} })).statusCode).toBe(
      401,
    );
  });
});
