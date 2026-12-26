import type { DbOrTrx } from '../db/index';
import { randomToken, sha256Hex } from './crypto';

/** Creates an opaque session; only sha256(token) is stored. Returns the raw token (shown once to the client). */
export async function createSession(
  db: DbOrTrx,
  userId: string,
  ttlDays: number,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 3600 * 1000);
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token_hash: sha256Hex(token), expires_at: expiresAt })
    .execute();
  return { token, expiresAt };
}
