import type { ReactNode } from 'react';
import { MantineProvider } from '@mantine/core';
import { DatesProvider } from '@mantine/dates';
import { Notifications } from '@mantine/notifications';
import { AuthProvider } from './auth/AuthContext';
import { theme } from './theme';
import './lib/dayjs';

/** UI providers (QueryClientProvider and the router are mounted outside — see main.tsx / test/render.tsx). */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <MantineProvider theme={theme} defaultColorScheme="light">
      <DatesProvider settings={{ locale: 'ru', firstDayOfWeek: 1, weekendDays: [0, 6] }}>
        {/* Bottom-right: top-right toasts covered the right-side booking drawer's title, badges and close button. */}
        <Notifications position="bottom-right" />
        <AuthProvider>{children}</AuthProvider>
      </DatesProvider>
    </MantineProvider>
  );
}
