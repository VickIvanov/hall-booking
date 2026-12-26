/** `X-Api-Key` authentication for the external REST API. Keys are stored as sha256 only. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Business } from '../../db/types';
import { sha256Hex } from '../../lib/crypto';
import { errors } from '../../lib/errors';

export interface ApiKeyPrincipal {
  apiKeyId: string;
  business: Business;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by requireApiKey on /external routes. */
    apiKey?: ApiKeyPrincipal;
  }
}

/** Issued keys are ~36 chars; anything much longer is junk and is refused without hashing / lookup. */
const MAX_KEY_LENGTH = 200;

/** Don't write last_used_at on every request. */
const LAST_USED_RESOLUTION_MS = 60_000;

export function makeRequireApiKey(app: FastifyInstance) {
  return async function requireApiKey(req: FastifyRequest): Promise<void> {
    const raw = req.headers['x-api-key'];
    const key = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (!key) throw errors.unauthorized('Нужен заголовок X-Api-Key');
    // An address that keeps failing is refused before the lookup, so a right guess cannot be told apart either.
    await app.limiters.apiKeyFailures.assertAvailable(req);
    const fail = async () => {
      await app.limiters.apiKeyFailures.consume(req);
      return errors.unauthorized('Неверный или отозванный API-ключ');
    };
    if (key.length > MAX_KEY_LENGTH) throw await fail();
    const row = await app.db
      .selectFrom('api_keys')
      .innerJoin('businesses', 'businesses.id', 'api_keys.business_id')
      .selectAll('businesses')
      .select(['api_keys.id as api_key_id', 'api_keys.last_used_at'])
      .where('api_keys.key_hash', '=', sha256Hex(key))
      .where('api_keys.revoked_at', 'is', null)
      .executeTakeFirst();
    if (!row) throw await fail();
    const { api_key_id, last_used_at, ...business } = row;
    const now = app.clock.now();
    if (!last_used_at || now.getTime() - last_used_at.getTime() > LAST_USED_RESOLUTION_MS) {
      await app.db.updateTable('api_keys').set({ last_used_at: now }).where('id', '=', api_key_id).execute();
    }
    req.apiKey = { apiKeyId: api_key_id, business };
  };
}

export function getApiKey(req: FastifyRequest): ApiKeyPrincipal {
  if (!req.apiKey) throw new Error('getApiKey() used on a route without requireApiKey');
  return req.apiKey;
}
