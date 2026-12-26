import type { Db } from '../../db/index';
import type { User } from '../../db/types';
import { sha256Hex } from '../../lib/crypto';
import { AppError, errors } from '../../lib/errors';
import { createSession } from '../../lib/sessions';

/** How long a requested code stays valid. */
export const OTP_TTL_MS = 5 * 60 * 1000;
/** Wrong guesses allowed per challenge; after that a new code must be requested. */
export const OTP_MAX_ATTEMPTS = 5;
/** Codes a single phone may request within OTP_REQUEST_WINDOW_MS (SMS cost / abuse guard). */
export const OTP_MAX_REQUESTS = 5;
export const OTP_REQUEST_WINDOW_MS = 10 * 60 * 1000;

/** Hash binds the code to the phone, so a stored hash is useless for any other number. */
export function otpHash(phone: string, code: string): string {
  return sha256Hex(`${phone}:${code}`);
}

/**
 * Starts a challenge for the phone. The prototype has no SMS provider: the code is the fixed test code.
 * Throws 429 when the phone requested too many codes recently.
 */
export async function requestOtp(db: Db, phone: string, code: string, now: Date): Promise<void> {
  const since = new Date(now.getTime() - OTP_REQUEST_WINDOW_MS);
  const recent = await db
    .selectFrom('otp_challenges')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('phone', '=', phone)
    .where('created_at', '>', since)
    .executeTakeFirstOrThrow();
  if (recent.n >= OTP_MAX_REQUESTS) throw errors.rateLimited('Слишком много запросов кода, попробуйте позже');

  await db
    .insertInto('otp_challenges')
    .values({
      phone,
      code_hash: otpHash(phone, code),
      expires_at: new Date(now.getTime() + OTP_TTL_MS),
      created_at: now,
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
  input: { phone: string; code: string; name?: string; now: Date; sessionTtlDays: number },
): Promise<VerifyResult> {
  const { phone, code, name, now } = input;
  // Wrong-code attempts must be committed, so the failure is decided inside the tx but thrown after it.
  const outcome = await db.transaction().execute(async (trx) => {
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
      return { error: new AppError(401, 'OTP_INVALID', 'Неверный код') };
    }

    await trx
      .updateTable('otp_challenges')
      .set({ consumed_at: now })
      .where('id', '=', challenge.id)
      .execute();

    const inserted = await trx
      .insertInto('users')
      .values({ phone, name: name ?? null })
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
