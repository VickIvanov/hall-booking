import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { apiPaths, type MyBookingDto } from '@hb/shared';
import { setToken } from '../api/client';
import { renderWithProviders } from '../test/render';
import { MyBookingsPage } from './MyBookingsPage';
import { apiError, at, json, ME, mockApi, myBooking, type Route } from './test-utils';

const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ID_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_BUSINESS = {
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  name: 'Танцы на Неве',
  slug: 'neva',
  timezone: 'Europe/Moscow',
};

function routes(items: () => MyBookingDto[], cancel?: Route['handler']): Route[] {
  return [
    { method: 'GET', path: apiPaths.me, handler: () => json(ME) },
    { method: 'GET', path: apiPaths.myBookings, handler: () => json({ items: items() }) },
    {
      method: 'POST',
      path: /^\/api\/v1\/me\/bookings\/[^/]+\/cancel$/,
      handler:
        cancel ??
        (({ url }) => {
          const id = url.pathname.split('/')[5]!;
          return json(myBooking({ id, status: 'cancelled', can_cancel: false, cancelled_at: at('09:00') }));
        }),
    },
  ];
}

const cards = () => screen.findAllByTestId('my-booking');

beforeEach(() => setToken('tkn'));
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MyBookingsPage /me', () => {
  it('lists upcoming bookings across businesses with status, price and cancel deadline', async () => {
    const { calls } = mockApi(
      routes(() => [
        myBooking({ id: ID_B, starts_at: at('15:00'), ends_at: at('16:00') }),
        myBooking({
          id: ID_A,
          business: OTHER_BUSINESS,
          hall: { id: ID_C, name: 'Зал у окна' },
          payment_status: 'paid',
        }),
      ]),
    );
    renderWithProviders(<MyBookingsPage />);
    const list = await cards();
    expect(list).toHaveLength(2);
    // Upcoming are sorted ascending: 10:00 (Неве) before 15:00 (Тест)
    expect(list[0]).toHaveTextContent('Танцы на Неве');
    expect(list[0]).toHaveTextContent('Зал у окна');
    expect(list[0]).toHaveTextContent('Оплачено');
    expect(list[1]).toHaveTextContent('Студия Тест');
    expect(list[1]).toHaveTextContent('15:00–16:00');
    expect(list[1]).toHaveTextContent('Не оплачено');
    expect(list[1]).toHaveTextContent('Подтверждено');
    expect(list[1]).toHaveTextContent(/Отменить можно до 14 января 2030, 10:00/);
    expect(within(list[0]!).getByRole('link', { name: 'Танцы на Неве' })).toHaveAttribute('href', '/b/neva');
    expect(calls.find((c) => c.path === apiPaths.myBookings)?.search).toBe('?scope=upcoming');
    expect(screen.getByText(/Анна, \+7 999 000-00-01/)).toBeInTheDocument();
  });

  it('filters by business when bookings span several companies', async () => {
    const user = userEvent.setup();
    mockApi(routes(() => [myBooking({ id: ID_B }), myBooking({ id: ID_A, business: OTHER_BUSINESS })]));
    renderWithProviders(<MyBookingsPage />);
    expect(await cards()).toHaveLength(2);
    await user.click(screen.getByRole('radio', { name: 'Танцы на Неве' }));
    expect(await cards()).toHaveLength(1);
    expect((await cards())[0]).toHaveTextContent('Танцы на Неве');
    await user.click(screen.getByRole('radio', { name: 'Все студии' }));
    expect(await cards()).toHaveLength(2);
  });

  it('switches scope to past / all', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi(routes(() => []));
    renderWithProviders(<MyBookingsPage />);
    expect(await screen.findByText('Предстоящих бронирований нет')).toBeInTheDocument();
    await user.click(screen.getByText('Прошедшие'));
    await waitFor(() => expect(calls.some((c) => c.search === '?scope=past')).toBe(true));
    expect(await screen.findByText('Бронирований пока нет')).toBeInTheDocument();
    await user.click(screen.getByText('Все'));
    await waitFor(() => expect(calls.some((c) => c.search === '?scope=all')).toBe(true));
  });

  it('cancels a booking with a reason and refreshes the list', async () => {
    const user = userEvent.setup();
    let cancelled = false;
    const { calls } = mockApi(
      routes(
        () => [
          cancelled
            ? myBooking({ id: ID_A, status: 'cancelled', can_cancel: false, cancelled_at: at('09:00') })
            : myBooking({ id: ID_A, payment_status: 'paid' }),
        ],
        () => {
          cancelled = true;
          return json(myBooking({ id: ID_A, status: 'cancelled', can_cancel: false }));
        },
      ),
    );
    renderWithProviders(<MyBookingsPage />);
    const [card] = await cards();
    await user.click(within(card!).getByRole('button', { name: 'Отменить' }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Бронирование оплачено');
    await user.type(within(dialog).getByLabelText(/Причина/), 'Заболела');
    await user.click(within(dialog).getByRole('button', { name: 'Отменить бронирование' }));

    expect(await screen.findByText('Бронирование отменено, время освобождено')).toBeInTheDocument();
    const cancelCall = calls.find((c) => c.method === 'POST');
    expect(cancelCall?.path).toBe(apiPaths.myBookingCancel(ID_A));
    expect(cancelCall?.body).toEqual({ reason: 'Заболела' });
    await waitFor(async () => expect((await cards())[0]).toHaveTextContent('Отменено'));
    expect(within((await cards())[0]!).queryByRole('button', { name: 'Отменить' })).not.toBeInTheDocument();
  });

  it('shows the policy message when the server refuses (CANCEL_POLICY)', async () => {
    const user = userEvent.setup();
    mockApi(
      routes(
        () => [myBooking({ id: ID_A })],
        () => apiError(422, 'CANCEL_POLICY', 'Отмена возможна не позднее чем за 24 ч'),
      ),
    );
    renderWithProviders(<MyBookingsPage />);
    const [card] = await cards();
    await user.click(within(card!).getByRole('button', { name: 'Отменить' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Отменить бронирование' }));
    expect(await within(dialog).findByText(/Срок онлайн-отмены уже истёк/)).toBeInTheDocument();
  });

  it('explains why a booking cannot be cancelled online after the deadline', async () => {
    mockApi(routes(() => [myBooking({ id: ID_A, can_cancel: false })]));
    renderWithProviders(<MyBookingsPage />);
    const [card] = await cards();
    expect(card).toHaveTextContent(
      /Срок онлайн-отмены истёк \(14 января 2030, 10:00\)\. Для отмены обратитесь в студию/,
    );
    // The client is pointed somewhere concrete, not just «contact the studio».
    expect(within(card!).getByRole('link', { name: /страниц[еа] студии/ })).toHaveAttribute(
      'href',
      '/b/test',
    );
    expect(within(card!).queryByRole('button', { name: 'Отменить' })).not.toBeInTheDocument();
  });

  it('shows cancelled bookings with the cancellation time and no actions', async () => {
    mockApi(
      routes(() => [
        myBooking({ id: ID_A, status: 'cancelled', can_cancel: false, cancelled_at: at('09:00') }),
      ]),
    );
    renderWithProviders(<MyBookingsPage />);
    const [card] = await cards();
    expect(card).toHaveTextContent('Отменено');
    expect(card).toHaveTextContent('Отменено 15 января 2030, 09:00');
    expect(card).not.toHaveTextContent('Не оплачено');
  });

  it('shows an error with retry when loading fails', async () => {
    mockApi([
      { method: 'GET', path: apiPaths.me, handler: () => json(ME) },
      { method: 'GET', path: apiPaths.myBookings, handler: () => apiError(500, 'INTERNAL', 'Сбой') },
    ]);
    renderWithProviders(<MyBookingsPage />);
    expect(await screen.findByText('Не удалось загрузить бронирования')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
  });
});
