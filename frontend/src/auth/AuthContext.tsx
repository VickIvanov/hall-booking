import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { authApi } from '../api/auth';
import { getToken, onUnauthorized, setToken } from '../api/client';
import { qk } from '../api/queryKeys';
import { AuthContext, type AuthState } from './context';

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [token, setTokenState] = useState<string | null>(() => getToken());

  const dropSession = useCallback(() => {
    setToken(null);
    setTokenState(null);
    queryClient.clear();
  }, [queryClient]);

  useEffect(() => {
    onUnauthorized(dropSession);
    return () => onUnauthorized(null);
  }, [dropSession]);

  const meQuery = useQuery({
    queryKey: [...qk.me, token],
    queryFn: authApi.me,
    enabled: !!token,
    staleTime: 60_000,
    retry: false,
  });

  const value = useMemo<AuthState>(
    () => ({
      token,
      user: meQuery.data?.user ?? null,
      memberships: meQuery.data?.memberships ?? [],
      isLoading: !!token && meQuery.isPending,
      isAuthenticated: !!token && !!meQuery.data,
      login(session) {
        setToken(session.token);
        setTokenState(session.token);
      },
      async logout() {
        try {
          await authApi.logout();
        } catch {
          /* ignore — drop locally anyway */
        }
        dropSession();
      },
      async refresh() {
        await queryClient.invalidateQueries({ queryKey: qk.me });
      },
    }),
    [token, meQuery.data, meQuery.isPending, dropSession, queryClient],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
