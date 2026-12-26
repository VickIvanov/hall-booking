import { sql } from 'kysely';
import type { Db } from '../../db/index';
import type { User } from '../../db/types';
import { sha256Hex } from '../../lib/crypto';
import { AppError, errors } from '../../lib/errors';
import { createSession } from '../../lib/sessions';

/** How long a requested code stays valid. */
export const OTP_TTL_MS = 5 * 60 * 1000;
/** Wrong guesses allowed per challenge; after that a new code must be requested. */
export const OTP_MAX_ATTEMPTS = 5;
/** Window of the request / failure caps below. */
export const OTP_REQUEST_WINDOW_MS = 10 * 60 * 1000;
/**
 * Unused codes one client (phone + IP) may request per window. Codes that were used to log in do not count, so
 * logging in repeatedly (a shared demo account) never locks anyone out; a stranger hammering someone's phone only
 * exhausts their own (phone, IP) budget.
 */
export const OTP_MAX_REQUESTS = 5;
/** Unused codes per phone per window from all addresses together (SMS cost / distributed abuse bound). */
export const OTP_MAX_REQUESTS_PER_PHONE = 30;
/** Wrong codes one client (phone + IP) may send per window — locks the guessing address, not the phone. */
export const OTP_MAX_FAILURES = 10;
/**
 * Wrong codes per phone from ALL addresses together per OTP_PHONE_FAILURE_WINDOW_MS. The per-(phone, IP) caps alone
 * do not bound the total: a distributed guesser (many IPs / IPv6 prefixes) would get 30 codes × 5 attempts per 10 min,
 * enough to find a 4-digit code within hours. Past this budget no code for the phone is accepted until the window
 * frees up — a deliberate trade-off: an attacker can delay the owner's login by up to an hour, never take over it.
 */
export const OTP_MAX_FAILURES_PER_PHONE = 15;
export const OTP_PHONE_FAILURE_WINDOW_MS = 60 * 60 * 1000;

/** Window of the per-address sign-up cap. */
export const SIGNUP_WINDOW_MS = 60 * 60 * 1000;

/** Hash binds the code to the phone, so a stored hash is useless for any other number. */
export function otpHash(phone: string, code: string): string {
  return sha256Hex(`${phone}:${code}`);
}

const retryAfterSec = (oldest: Date, now: Date) =>
  Math.max(1, Math.ceil((oldest.getTime() + OTP_REQUEST_WINDOW_MS - now.getTime()) / 1000));

function tooMany(what: string, oldest: Date, now: Date): AppError {
  const sec = retryAfterSec(oldest, now);
  return errors.rateLimited(`${what}. Повторите через ${Math.ceil(sec / 60)} мин`, sec);
}

/**
 * Starts a challenge for the phone. The prototype has no SMS provider: the code is the fixed test code.
 * Throws 429 (with retry_after_sec) when this client or this phone requested too many unused codes recently.
 */
export async function requestOtp(
  db: Db,
  phone: string,
  code: string,
  now: Date,
  ip: string,
  maxPerIp = Number.POSITIVE_INFINITY,
): Promise<void> {
  const since = new Date(now.getTime() - OTP_REQUEST_WINDOW_MS);
  // Across all phones: one address cannot run challenges (and sign-ups) for an unbounded number of numbers.
  const fromIp = await db
    .selectFrom('otp_challenges')
    .select((eb) => [eb.fn.countAll<number>().as('n'), eb.fn.min('created_at').as('oldest')])
    .where('requested_ip', '=', ip)
    .where('created_at', '>', since)
    .executeTakeFirstOrThrow();
  if (fromIp.n >= maxPerIp && fromIp.oldest) {
    throw tooMany('Слишком много запросов кода с этого адреса', fromIp.oldest, now);
  }
  const recent = await db
    .selectFrom('otp_challenges')
    .select((eb) => [
      eb.fn.countAll<number>().as('total'),
      eb.fn.count<number>('id').filterWhere('requested_ip', '=', ip).as('mine'),
      eb.fn.min('created_at').as('oldest'),
      eb.fn.min('created_at').filterWhere('requested_ip', '=', ip).as('my_oldest'),
    ])
    .where('phone', '=', phone)
    .where('created_at', '>', since)
    .where('consumed_at', 'is', null)
    .executeTakeFirstOrThrow();
  if (recent.mine >= OTP_MAX_REQUESTS && recent.my_oldest) {
    throw tooMany('Слишком много запросов кода', recent.my_oldest, now);
  }
  if (recent.total >= OTP_MAX_REQUESTS_PER_PHONE && recent.oldest) {
    throw tooMany('Слишком много запросов кода для этого номера', recent.oldest, now);
  }

  await db
    .insertInto('otp_challenges')
    .values({
      phone,
      code_hash: otpHash(phone, code),
      expires_at: new Date(now.getTime() + OTP_TTL_MS),
      created_at: now,
      requested_ip: ip,
    })
    .execute();
}

export interface VerifyResult {
  token: string;
  expiresAt: Date;
  user: User;
  isNewUser: boolean;
}

/**
 * Checks the code against the latest live challenge of the phone (row-locked, so parallel guesses are counted
 * correctly), consumes it, upserts the user and opens a session.
 */
export async function verifyOtp(
  db: Db,
  input: {
    phone: string;
    code: string;
    name?: string;
    now: Date;
    sessionTtlDays: number;
    ip: string;
    /** New accounts this address may create per hour (default: unlimited). */
    maxSignupsPerHour?: number;
    /** Called when the per-phone wrong-code budget refuses a verify (alerting / logs). */
    onPhoneLocked?: (info: { phone: string; failures: number }) => void;
  },
): Promise<VerifyResult> {
  const { phone, code, name, now, ip } = input;
  const maxSignups = input.maxSignupsPerHour ?? Number.POSITIVE_INFINITY;
  const since = new Date(now.getTime() - OTP_REQUEST_WINDOW_MS);
  // Wrong-code attempts must be committed, so the failure is decided inside the tx but thrown after it.
  const outcome = await db.transaction().execute(async (trx) => {
    const failures = await trx
      .selectFrom('otp_failures')
      .select((eb) => [eb.fn.countAll<number>().as('n'), eb.fn.min('created_at').as('oldest')])
      .where('phone', '=', phone)
      .where('ip', '=', ip)
      .where('created_at', '>', since)
      .executeTakeFirstOrThrow();
    if (failures.n >= OTP_MAX_FAILURES && failures.oldest) {
      return { error: tooMany('Слишком много неверных попыток', failures.oldest, now) };
    }
    // Serialize verifies of one phone so parallel guesses from many addresses are all counted against the budget.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`otp|${phone}`}, 0))`.execute(trx);
    const phoneFailures = await trx
      .selectFrom('otp_failures')
      .select((eb) => [eb.fn.countAll<number>().as('n'), eb.fn.min('created_at').as('oldest')])
      .where('phone', '=', phone)
      .where('created_at', '>', new Date(now.getTime() - OTP_PHONE_FAILURE_WINDOW_MS))
      .executeTakeFirstOrThrow();
    if (phoneFailures.n >= OTP_MAX_FAILURES_PER_PHONE && phoneFailures.oldest) {
      input.onPhoneLocked?.({ phone, failures: phoneFailures.n });
      const sec = Math.max(
        1,
        Math.ceil((phoneFailures.oldest.getTime() + OTP_PHONE_FAILURE_WINDOW_MS - now.getTime()) / 1000),
      );
      return {
        error: errors.rateLimited(
          `Слишком много неверных попыток для этого номера. Повторите через ${Math.ceil(sec / 60)} мин`,
          sec,
        ),
      };
    }
    const fail = async () => {
      await trx.insertInto('otp_failures').values({ phone, ip, created_at: now }).execute();
    };
    const challenge = await trx
      .selectFrom('otp_challenges')
      .selectAll()
      .where('phone', '=', phone)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', now)
      .orderBy('created_at', 'desc')
      .limit(1)
      .forUpdate()
      .executeTakeFirst();
    if (!challenge) {
      await fail();
      return { error: new AppError(401, 'OTP_INVALID', 'Код истёк или не запрашивался, запросите новый') };
    }
    if (challenge.attempts >= OTP_MAX_ATTEMPTS) {
      return { error: errors.rateLimited('Слишком много неверных попыток, запросите новый код') };
    }
    if (challenge.code_hash !== otpHash(phone, code)) {
      await trx
        .updateTable('otp_challenges')
        .set({ attempts: challenge.attempts + 1 })
        .where('id', '=', challenge.id)
        .execute();
      await fail();
      return { error: new AppError(401, 'OTP_INVALID', 'Неверный код') };
    }

    const existing = await trx.selectFrom('users').select('id').where('phone', '=', phone).executeTakeFirst();
    if (!existing && Number.isFinite(maxSignups)) {
      // Serialize sign-ups of one address so parallel verifies are counted correctly.
      await sql`select pg_advisory_xact_lock(hashtextextended(${`signup|${ip}`}, 0))`.execute(trx);
      const signups = await trx
        .selectFrom('users')
        .select((eb) => [eb.fn.countAll<number>().as('n'), eb.fn.min('created_at').as('oldest')])
        .where('signup_ip', '=', ip)
        .where('created_at', '>', new Date(now.getTime() - SIGNUP_WINDOW_MS))
        .executeTakeFirstOrThrow();
      if (signups.n >= maxSignups && signups.oldest) {
        const sec = Math.max(
          1,
          Math.ceil((signups.oldest.getTime() + SIGNUP_WINDOW_MS - now.getTime()) / 1000),
        );
        // The challenge stays unconsumed: the code still works once the window frees up.
        return {
          error: errors.rateLimited(
            `Слишком много новых аккаунтов с этого адреса. Повторите через ${Math.ceil(sec / 60)} мин`,
            sec,
          ),
        };
      }
    }

    await trx
      .updateTable('otp_challenges')
      .set({ consumed_at: now })
      .where('id', '=', challenge.id)
      .execute();

    const inserted = await trx
      .insertInto('users')
      .values({ phone, name: name ?? null, signup_ip: ip, created_at: now })
      .onConflict((oc) => oc.column('phone').doNothing())
      .returningAll()
      .executeTakeFirst();
    let user: User;
    if (inserted) {
      user = inserted;
    } else {
      user = await trx.selectFrom('users').selectAll().where('phone', '=', phone).executeTakeFirstOrThrow();
      if (name && !user.name) {
        user = await trx
          .updateTable('users')
          .set({ name })
          .where('id', '=', user.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      }
    }
    const session = await createSession(trx, user.id, input.sessionTtlDays);
    return { result: { token: session.token, expiresAt: session.expiresAt, user, isNewUser: !!inserted } };
  });
  if ('error' in outcome) throw outcome.error;
  return outcome.result;
}
