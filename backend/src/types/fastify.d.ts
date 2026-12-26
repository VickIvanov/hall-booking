import type { preHandlerAsyncHookHandler } from 'fastify';
import type { MemberRole } from '@hb/shared';
import type { Config } from '../config';
import type { Db } from '../db/index';
import type { Limiters } from '../lib/limiters';
import type { Business } from '../db/types';

export interface AuthUser {
  id: string;
  phone: string;
  name: string | null;
  sessionId: string;
}

export interface Clock {
  now(): Date;
}

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
    config: Config;
    /** Injectable clock — use app.clock.now() for business rules ("in the future", cancel policy) so tests can pin time. */
    clock: Clock;
    /** preHandler: 401 unless a valid session bearer was sent. */
    requireAuth: preHandlerAsyncHookHandler;
    /**
     * preHandler for /businesses/:bid/... routes: requires auth, loads the business, checks membership.
     * Non-member or unknown bid → 404 NOT_FOUND (no existence leak). Sets request.business / request.memberRole.
     */
    requireBusiness: preHandlerAsyncHookHandler;
    /** Counters shared across routes (promo tries, failed API-key auth) — see lib/limiters.ts. */
    limiters: Limiters;
  }
  interface FastifyRequest {
    user: AuthUser | null;
    business: Business | null;
    memberRole: MemberRole | null;
    /** Set only by registerRawJsonParser (signed endpoints). */
    rawBody?: string;
  }
}
