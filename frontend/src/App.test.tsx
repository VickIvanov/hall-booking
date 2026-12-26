import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AppProviders } from './providers';
import { routes } from './routes';
import { ApiError, apiFetch, errorMessage, setToken } from './api/client';

function renderRoute(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AppProviders>
        <RouterProvider router={router} />
      </AppProviders>
    </QueryClientProvider>,
  );
  return router;
}

describe('frontend smoke', () => {
  it('renders the landing page', async () => {
    renderRoute('/');
    expect(await screen.findByText('Онлайн-бронирование залов')).toBeInTheDocument();
  });

  it('landing page leads to the demo booking page and shows demo credentials', async () => {
    renderRoute('/');
    const demo = await screen.findByRole('link', { name: 'Студия Ипанема (демо)' });
    expect(demo).toHaveAttribute('href', '/b/ipanema-demo');
    const creds = screen.getByTestId('demo-credentials');
    expect(creds).toHaveTextContent('+7 999 000-00-00');
    expect(creds).toHaveTextContent('0000');
  });

  it('redirects unauthenticated admin to login', async () => {
    const router = renderRoute('/admin/00000000-0000-4000-8000-000000000000/calendar');
    expect(await screen.findByText('Вход для администратора')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/admin/login');
  });

  it('API client sends bearer and parses uniform errors', async () => {
    setToken('tkn');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'SLOT_TAKEN', message: 'Это время уже занято' } }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const err = await apiFetch('POST', '/api/v1/x', { a: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('SLOT_TAKEN');
    expect((err as ApiError).status).toBe(409);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tkn');
    vi.unstubAllGlobals();
  });

  it('errorMessage shows validation details instead of the bare title', () => {
    const details = [
      { path: '/phone', message: 'Неверный номер телефона' },
      { path: '/name', message: 'Укажите имя' },
      { path: '/phone', message: 'Неверный номер телефона' },
    ];
    expect(errorMessage(new ApiError(400, 'VALIDATION_ERROR', 'Ошибка валидации', details))).toBe(
      'Неверный номер телефона; Укажите имя',
    );
    expect(errorMessage(new ApiError(400, 'VALIDATION_ERROR', 'Ошибка валидации'))).toBe('Ошибка валидации');
    expect(errorMessage(new ApiError(400, 'VALIDATION_ERROR', 'Ошибка валидации', [{ x: 1 }]))).toBe(
      'Ошибка валидации',
    );
    expect(errorMessage(new ApiError(409, 'SLOT_TAKEN', 'Это время уже занято', [{ message: 'x' }]))).toBe(
      'Это время уже занято',
    );
  });
});
