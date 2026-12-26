import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { Center, Loader } from '@mantine/core';
import { useAuth } from './useAuth';

/** Redirects to `loginPath?next=<current>` when not authenticated. */
export function RequireAuth({ children, loginPath }: { children: ReactNode; loginPath: string }) {
  const auth = useAuth();
  const location = useLocation();
  if (auth.isLoading) {
    return (
      <Center h="60vh">
        <Loader />
      </Center>
    );
  }
  if (!auth.isAuthenticated) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`${loginPath}?next=${next}`} replace />;
  }
  return <>{children}</>;
}
