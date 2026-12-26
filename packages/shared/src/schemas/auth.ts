import { z } from 'zod';
import { IsoDateTime, PhoneInput, Uuid } from './common';

// POST /api/v1/auth/otp/request
export const OtpRequestBody = z.object({ phone: PhoneInput });
export type OtpRequestBody = z.input<typeof OtpRequestBody>;
export const OtpRequestResponse = z.object({
  ok: z.literal(true),
  /** Prototype only: hint shown in the UI ("код 0000"). */
  dev_code_hint: z.string().nullable(),
});
export type OtpRequestResponse = z.infer<typeof OtpRequestResponse>;

// POST /api/v1/auth/otp/verify  (rate-limited; wrong code → 401 OTP_INVALID; too many → 429 RATE_LIMITED)
export const OtpVerifyBody = z.object({
  phone: PhoneInput,
  code: z.string().regex(/^\d{4,6}$/, 'Код состоит из цифр'),
  /** Optional display name; stored if the user has none yet. */
  name: z.string().trim().min(1).max(100).optional(),
});
export type OtpVerifyBody = z.input<typeof OtpVerifyBody>;

export const UserDto = z.object({
  id: Uuid,
  phone: z.string(),
  name: z.string().nullable(),
});
export type UserDto = z.infer<typeof UserDto>;

export const MemberRole = z.enum(['owner', 'admin']);
export type MemberRole = z.infer<typeof MemberRole>;

export const MembershipDto = z.object({
  business_id: Uuid,
  name: z.string(),
  slug: z.string(),
  role: MemberRole,
});
export type MembershipDto = z.infer<typeof MembershipDto>;

export const OtpVerifyResponse = z.object({
  /** Opaque session token; send as `Authorization: Bearer <token>`. */
  token: z.string(),
  expires_at: IsoDateTime,
  user: UserDto,
  /** true when the user was created by this verification (→ onboarding). */
  is_new_user: z.boolean(),
});
export type OtpVerifyResponse = z.infer<typeof OtpVerifyResponse>;

// GET /api/v1/auth/me
export const MeResponse = z.object({
  user: UserDto,
  memberships: z.array(MembershipDto),
});
export type MeResponse = z.infer<typeof MeResponse>;

// PATCH /api/v1/auth/me
export const UpdateMeBody = z.object({ name: z.string().trim().min(1).max(100) });
export type UpdateMeBody = z.input<typeof UpdateMeBody>;

// POST /api/v1/auth/logout → 204
