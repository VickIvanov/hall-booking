import fp from 'fastify-plugin';
import type { FastifyRequest } from 'fastify';
import type { MemberRole } from '@hb/shared';
import type { DbOrTrx } from '../db/index';
import type { Business } from '../db/types';
import { errors } from './errors';
import { requireUser } from './auth';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Loads a business the user is a member of; unknown or foreign → 404 (never 403, to not leak existence). */
export async function loadMemberBusiness(
  db: DbOrTrx,
  userId: string,
  businessId: string,
): Promise<{ business: Business; role: MemberRole }> {
  if (!UUID_RE.test(businessId)) throw errors.notFound('Бизнес не найден');
  const row = await db
    .selectFrom('businesses')
    .innerJoin('business_members', 'business_members.business_id', 'businesses.id')
    .selectAll('businesses')
    .select('business_members.role')
    .where('businesses.id', '=', businessId)
    .where('business_members.user_id', '=', userId)
    .executeTakeFirst();
  if (!row) throw errors.notFound('Бизнес не найден');
  const { role, ...business } = row;
  return { business, role };
}

/** For handlers behind app.requireBusiness: returns the scoped business (throws if the guard was not applied). */
export function getBusiness(request: FastifyRequest): Business {
  if (!request.business) throw new Error('getBusiness() used on a route without app.requireBusiness');
  return request.business;
}

/**
 * Throws 403 unless the member has one of the roles. Roles: owner — everything; admin — day-to-day operations
 * (calendar, bookings, halls, pricing) but not the business settings and integrations (webhook secrets, API keys).
 */
export function requireRole(request: FastifyRequest, roles: MemberRole[]): void {
  if (!request.memberRole || !roles.includes(request.memberRole)) throw errors.forbidden();
}

/** preHandler for owner-only routes; use after app.requireBusiness. */
export async function ownerOnly(request: FastifyRequest): Promise<void> {
  requireRole(request, ['owner']);
}

export const businessGuardPlugin = fp(async (app) => {
  app.decorateRequest('business', null);
  app.decorateRequest('memberRole', null);
  app.decorate('requireBusiness', async (request: FastifyRequest) => {
    const user = requireUser(request);
    const bid = (request.params as { bid?: string }).bid;
    if (!bid) throw new Error('requireBusiness used on a route without :bid');
    const { business, role } = await loadMemberBusiness(app.db, user.id, bid);
    request.business = business;
    request.memberRole = role;
  });
});
