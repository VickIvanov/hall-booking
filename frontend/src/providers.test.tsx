import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen } from '@testing-library/react';
import { notifications } from '@mantine/notifications';
import { renderWithProviders } from './test/render';

afterEach(() => vi.unstubAllGlobals());

describe('AppProviders notifications', () => {
  it('shows toasts at the bottom right, away from the drawer header and its close button', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 })); // AuthProvider's /auth/me
    renderWithProviders(<div />);
    act(() => {
      notifications.show({ message: 'Бронирование создано' });
    });
    const toast = await screen.findByText('Бронирование создано');
    expect(toast.closest('[data-position]')).toHaveAttribute('data-position', 'bottom-right');
  });
});
