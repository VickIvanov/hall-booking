import { Navigate } from 'react-router-dom';
import { useAuth } from '../auth/useAuth';

/** /admin → onboarding (no businesses yet) or the first business's calendar. */
export function AdminIndexPage() {
  const { memberships } = useAuth();
  const first = memberships[0];
  if (!first) return <Navigate to="/admin/onboarding" replace />;
  return <Navigate to={`/admin/${first.business_id}/calendar`} replace />;
}
