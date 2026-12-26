import {
  apiPaths,
  type MeResponse,
  type OtpRequestBody,
  type OtpRequestResponse,
  type OtpVerifyBody,
  type OtpVerifyResponse,
  type UpdateMeBody,
} from '@hb/shared';
import { api } from './client';

export const authApi = {
  requestOtp: (body: OtpRequestBody) => api.post<OtpRequestResponse>(apiPaths.otpRequest, body),
  verifyOtp: (body: OtpVerifyBody) => api.post<OtpVerifyResponse>(apiPaths.otpVerify, body),
  me: () => api.get<MeResponse>(apiPaths.me),
  updateMe: (body: UpdateMeBody) => api.patch<MeResponse>(apiPaths.me, body),
  logout: () => api.post<void>(apiPaths.logout),
};
