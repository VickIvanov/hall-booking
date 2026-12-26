import type { RouteObject } from 'react-router-dom';
import { RequireAuth } from './auth/RequireAuth';
import { NotFoundPage } from './components/NotFoundPage';
import { AdminLayout } from './admin/AdminLayout';
import { AdminIndexPage } from './admin/AdminIndexPage';
import { LoginPage } from './admin/LoginPage';
import { OnboardingPage } from './admin/OnboardingPage';
import { CalendarPage } from './admin/CalendarPage';
import { HallsPage } from './admin/HallsPage';
import { HallEditPage } from './admin/HallEditPage';
import { PricingPage } from './admin/PricingPage';
import { IntegrationsPage } from './admin/IntegrationsPage';
import { AnalyticsPage } from './admin/AnalyticsPage';
import { SettingsPage } from './admin/SettingsPage';
import { ClientLayout } from './client/ClientLayout';
import { LandingPage } from './client/LandingPage';
import { BusinessPage } from './client/BusinessPage';
import { ClientLoginPage } from './client/ClientLoginPage';
import { MyBookingsPage } from './client/MyBookingsPage';

/**
 * All routes. Admin: /admin/login, /admin/onboarding, /admin (→ first business), /admin/:bid/<section>.
 * Client: /, /b/:slug (public booking page), /login?next=, /me (my bookings).
 */
export const routes: RouteObject[] = [
  {
    element: <ClientLayout />,
    children: [
      { path: '/', element: <LandingPage /> },
      { path: '/b/:slug', element: <BusinessPage /> },
      { path: '/login', element: <ClientLoginPage /> },
      {
        path: '/me',
        element: (
          <RequireAuth loginPath="/login">
            <MyBookingsPage />
          </RequireAuth>
        ),
      },
    ],
  },
  { path: '/admin/login', element: <LoginPage /> },
  {
    path: '/admin/onboarding',
    element: (
      <RequireAuth loginPath="/admin/login">
        <OnboardingPage />
      </RequireAuth>
    ),
  },
  {
    path: '/admin',
    element: (
      <RequireAuth loginPath="/admin/login">
        <AdminIndexPage />
      </RequireAuth>
    ),
  },
  {
    path: '/admin/:bid',
    element: (
      <RequireAuth loginPath="/admin/login">
        <AdminLayout />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <CalendarPage /> },
      { path: 'calendar', element: <CalendarPage /> },
      { path: 'halls', element: <HallsPage /> },
      { path: 'halls/:hallId', element: <HallEditPage /> },
      { path: 'pricing', element: <PricingPage /> },
      { path: 'integrations', element: <IntegrationsPage /> },
      { path: 'analytics', element: <AnalyticsPage /> },
      { path: 'settings', element: <SettingsPage /> },
    ],
  },
  { path: '*', element: <NotFoundPage /> },
];
