import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

/**
 * Auth (prefix /api/v1):
 *  POST /auth/otp/request   OtpRequestBody → OtpRequestResponse
 *  POST /auth/otp/verify    OtpVerifyBody → OtpVerifyResponse (rate-limited; code = config.OTP_TEST_CODE)
 *  GET  /auth/me            → MeResponse (requireAuth)
 *  PATCH /auth/me           UpdateMeBody → MeResponse
 *  POST /auth/logout        → 204 (revokes current session)
 */
const authRoutes: FastifyPluginAsyncZod = async (app) => {
  void app;
};

export default authRoutes;
