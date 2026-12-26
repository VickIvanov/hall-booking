import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  MeResponse,
  OtpRequestBody,
  OtpRequestResponse,
  OtpVerifyBody,
  OtpVerifyResponse,
  UpdateMeBody,
  type MembershipDto,
} from '@hb/shared';
import { z } from 'zod';
import type { DbOrTrx } from '../../db/index';
import { requireUser } from '../../lib/auth';
import { toIso } from '../../lib/mappers';
import { requestOtp, verifyOtp } from './otp';

/**
 * Auth (prefix /api/v1):
 *  POST /auth/otp/request   OtpRequestBody → OtpRequestResponse
 *  POST /auth/otp/verify    OtpVerifyBody → OtpVerifyResponse (rate-limited; code = config.OTP_TEST_CODE)
 *  GET  /auth/me            → MeResponse (requireAuth)
 *  PATCH /auth/me           UpdateMeBody → MeResponse
 *  POST /auth/logout        → 204 (revokes current session)
 *
 * Brute force protection is layered (otp.ts): a per (IP, phone) route rate limit, caps on unused codes per
 * (phone, IP) and per phone, a per-challenge wrong-attempt lockout, a per (phone, IP) wrong-code cap and a per-phone
 * wrong-code budget across all addresses (bounds distributed guessing; it can delay the owner by up to an hour,
 * logged as a warning). req.ip is the real client address only with a correct TRUST_PROXY (see config.ts).
 */

/** Rate-limit bucket per client IP + phone (the body schema has already normalized the phone by preHandler). */
const ipPhoneKey = (req: { ip: string; body: unknown }) =>
  `${req.ip}|${(req.body as { phone?: string } | undefined)?.phone ?? ''}`;

const otpRateLimit = {
  max: 10,
  timeWindow: '1 minute',
  hook: 'preHandler' as const,
  keyGenerator: ipPhoneKey,
};

export async function loadMemberships(db: DbOrTrx, userId: string): Promise<MembershipDto[]> {
  return db
    .selectFrom('business_members')
    .innerJoin('businesses', 'businesses.id', 'business_members.business_id')
    .select(['businesses.id as business_id', 'businesses.name', 'businesses.slug', 'business_members.role'])
    .where('business_members.user_id', '=', userId)
    .orderBy('businesses.created_at', 'asc')
    .orderBy('businesses.id', 'asc')
    .execute();
}

const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/auth/otp/request',
    {
      schema: { tags: ['auth'], body: OtpRequestBody, response: { 200: OtpRequestResponse } },
      config: { rateLimit: otpRateLimit },
    },
    async (req) => {
      await requestOtp(
        app.db,
        req.body.phone,
        app.config.OTP_TEST_CODE,
        app.clock.now(),
        req.ip,
        app.config.OTP_REQUESTS_PER_IP,
      );
      // No SMS gateway in the prototype: the UI shows the fixed code as a hint.
      return { ok: true as const, dev_code_hint: app.config.OTP_TEST_CODE };
    },
  );

  app.post(
    '/auth/otp/verify',
    {
      schema: { tags: ['auth'], body: OtpVerifyBody, response: { 200: OtpVerifyResponse } },
      config: { rateLimit: otpRateLimit },
    },
    async (req) => {
      const res = await verifyOtp(app.db, {
        phone: req.body.phone,
        code: req.body.code,
        name: req.body.name,
        now: app.clock.now(),
        sessionTtlDays: app.config.SESSION_TTL_DAYS,
        ip: req.ip,
        maxSignupsPerHour: app.config.SIGNUPS_PER_IP_PER_HOUR,
        onPhoneLocked: ({ phone, failures }) =>
          req.log.warn(
            { phone: `${phone.slice(0, 4)}…${phone.slice(-2)}`, failures },
            'OTP wrong-code budget of a phone exhausted (possible distributed brute force)',
          ),
      });
      return {
        token: res.token,
        expires_at: toIso(res.expiresAt),
        user: { id: res.user.id, phone: res.user.phone, name: res.user.name },
        is_new_user: res.isNewUser,
      };
    },
  );

  app.get(
    '/auth/me',
    {
      preHandler: app.requireAuth,
      schema: { tags: ['auth'], security: [{ bearer: [] }], response: { 200: MeResponse } },
    },
    async (req) => {
      const user = requireUser(req);
      return {
        user: { id: user.id, phone: user.phone, name: user.name },
        memberships: await loadMemberships(app.db, user.id),
      };
    },
  );

  app.patch(
    '/auth/me',
    {
      preHandler: app.requireAuth,
      schema: {
        tags: ['auth'],
        security: [{ bearer: [] }],
        body: UpdateMeBody,
        response: { 200: MeResponse },
      },
    },
    async (req) => {
      const current = requireUser(req);
      const user = await app.db
        .updateTable('users')
        .set({ name: req.body.name })
        .where('id', '=', current.id)
        .returning(['id', 'phone', 'name'])
        .executeTakeFirstOrThrow();
      return { user, memberships: await loadMemberships(app.db, user.id) };
    },
  );

  app.post(
    '/auth/logout',
    {
      preHandler: app.requireAuth,
      schema: { tags: ['auth'], security: [{ bearer: [] }], response: { 204: z.null() } },
    },
    async (req, reply) => {
      const user = requireUser(req);
      await app.db
        .updateTable('sessions')
        .set({ revoked_at: app.clock.now() })
        .where('id', '=', user.sessionId)
        .execute();
      return reply.status(204).send(null);
    },
  );
};

export default authRoutes;
