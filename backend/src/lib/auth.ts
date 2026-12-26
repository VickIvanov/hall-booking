import fp from 'fastify-plugin';
import type { FastifyRequest } from 'fastify';
import type { AuthUser } from '../types/fastify';
import { sha256Hex } from './crypto';
import { errors } from './errors';

/**
 * Parses `Authorization: Bearer <session token>` on every request into request.user (null when absent/invalid —
 * routes decide whether auth is required via app.requireAuth / requireUser()).
 */
export const authPlugin = fp(async (app) => {
  app.decorateRequest('user', null);

  app.addHook('onRequest', async (request) => {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) return;
    const token = header.slice('Bearer '.length).trim();
    if (!token) return;
    const row = await app.db
      .selectFrom('sessions')
      .innerJoin('users', 'users.id', 'sessions.user_id')
      .select(['sessions.id as session_id', 'users.id', 'users.phone', 'users.name'])
      .where('sessions.token_hash', '=', sha256Hex(token))
      .where('sessions.revoked_at', 'is', null)
      .where('sessions.expires_at', '>', app.clock.now())
      .executeTakeFirst();
    if (row) request.user = { id: row.id, phone: row.phone, name: row.name, sessionId: row.session_id };
  });

  app.decorate('requireAuth', async (request: FastifyRequest) => {
    if (!request.user) throw errors.unauthorized();
  });
});

/** Returns the authenticated user or throws 401. */
export function requireUser(request: FastifyRequest): AuthUser {
  if (!request.user) throw errors.unauthorized();
  return request.user;
}
