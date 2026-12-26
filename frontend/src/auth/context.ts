import { createContext } from 'react';
import type { MembershipDto, OtpVerifyResponse, UserDto } from '@hb/shared';

export interface AuthState {
  token: string | null;
  user: UserDto | null;
  memberships: MembershipDto[];
  /** true while the stored token is being validated (GET /auth/me). */
  isLoading: boolean;
  isAuthenticated: boolean;
  /** Store the session after OTP verification. */
  login(session: OtpVerifyResponse): void;
  logout(): Promise<void>;
  /** Re-fetch /auth/me (e.g. after creating a business). */
  refresh(): Promise<void>;
}

export const AuthContext = createContext<AuthState | null>(null);
