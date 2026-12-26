import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import {
  apiPaths,
  formatRub as formatRubRaw,
  type ClientCreateBookingBody,
  type QuoteBody,
} from '@hb/shared';
import { setToken } from '../api/client';
import { renderWithProviders } from '../test/render';
import { BusinessPage } from './BusinessPage';
import {
  apiError,
  at,
  business,
  DATE,
  HALL2_ID,
  HALL_ID,
  hallAvailability,
  json,
  makeSlots,
  ME,
  mockApi,
  myBooking,
  quoteFor,
  type Route as ApiRoute,
} from './test-utils';

const SLUG = 'test';
/** formatRub with plain spaces: testing-library normalizes element text (NBSP → space) but not the expectation. */
const formatRub = (kopecks: number) => formatRubRaw(kopecks).replace(/\s/g, ' ');
const SLOTS = makeSlots('09:00', '13:00', { unavailable: ['11:00'] });

function baseRoutes(overrides: Partial<Record<'availability' | 'create' | 'me', ApiRoute['handler']>> = {}) {
  const routes: ApiRoute[] = [
    { method: 'GET', path: apiPaths.publicBusiness(SLUG), handler: () => json(business()) },
    {
      method: 'GET',
      path: apiPaths.publicAvailability(SLUG),
      handler:
        overrides.availability ??
        (({ url }) =>
          json({
            date: url.searchParams.get('date'),
            timezone: 'Europe/Moscow',
            halls: [hallAvailability(HALL_ID, SLOTS), hallAvailability(HALL2_ID, [])],
          })),
    },
    {
      method: 'POST',
      path: apiPaths.publicQuote(SLUG),
      handler: ({ body }) => json(quoteFor(body as QuoteBody)),
    },
    {
      method: 'POST',
      path: apiPaths.publicBookings(SLUG),
      handler:
        overrides.create ??
        (({ body }) => {
          const b = body as ClientCreateBookingBody;
          return json(myBooking({ starts_at: b.starts_at, ends_at: b.ends_at, total_price: 300000 }), 201);
        }),
    },
    { method: 'GET', path: apiPaths.me, handler: overrides.me ?? (() => json(ME)) },
    { method: 'POST', path: apiPaths.otpRequest, handler: () => json({ ok: true, dev_code_hint: '0000' }) },
    {
      method: 'POST',
      path: apiPaths.otpVerify,
      handler: () =>
        json({ token: 'new-token', expires_at: '2031-01-01T00:00:00Z', user: ME.user, is_new_user: false }),
    },
  ];
  return routes;
}

function renderPage(path = `/b/${SLUG}?date=${DATE}`) {
  return renderWithProviders(
    <Routes>
      <Route path="/b/:slug" element={<BusinessPage />} />
      <Route path="/me" element={<div>Кабинет</div>} />
    </Routes>,
    { route: path },
  );
}

const slot = (hm: string) => screen.findByTestId(`slot-${hm}`);

async function selectTenToNoon(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await slot('10:00'));
  await user.click(await slot('10:30'));
  // 10:00–11:00, then «Продолжить» opens the booking drawer (mobile layout in jsdom).
  const bar = await screen.findByTestId('selection-bar');
  expect(bar).toHaveTextContent('10:00–11:00 · 1 ч');
  return bar;
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('BusinessPage /b/:slug', () => {
  it('shows business info, halls with price and day status, and the availability grid', async () => {
    mockApi(baseRoutes());
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Студия Тест' })).toBeInTheDocument();
    expect(screen.getByTestId('business-location')).toHaveTextContent('ул. Тестовая, 1');
    expect(screen.getByText(/не позднее чем за 24 часа до начала/)).toBeInTheDocument();

    const halls = screen.getByRole('radiogroup', { name: 'Зал' });
    expect(within(halls).getByRole('radio', { name: /Большой зал/ })).toHaveAttribute('aria-checked', 'true');
    expect(await within(halls).findByText('Есть время')).toBeInTheDocument();
    expect(within(halls).getByText('Закрыто')).toBeInTheDocument();
    // the selected day's price, labelled with that day (tariffs differ by weekday); a closed hall shows none
    const prices = within(halls).getAllByTestId('hall-price');
    expect(prices).toHaveLength(1);
    expect(prices[0]).toHaveTextContent(`${formatRub(150000)}/ч на вт, 15 янв.`);

    expect(await slot('09:00')).toBeEnabled();
    expect(await slot('11:00')).toBeDisabled();
  });

  it('requests availability for the selected date and switches date via the day strip', async () => {
    const { calls } = mockApi(baseRoutes());
    const user = userEvent.setup();
    renderPage();
    await slot('09:00');
    expect(
      calls.some((c) => c.path === apiPaths.publicAvailability(SLUG) && c.search === `?date=${DATE}`),
    ).toBe(true);
    const days = screen.getByRole('radiogroup', { name: 'Дата' });
    const selectedDay = within(days).getByRole('radio', { checked: true });
    expect(selectedDay).toHaveAccessibleName(/15 января/);

    // Select a time, then switch to another day: the selection is dropped and that day is loaded.
    await user.click(await slot('09:00'));
    expect(screen.getByTestId('selection-bar')).toBeInTheDocument();
    const [firstDay] = within(days).getAllByRole('radio');
    await user.click(firstDay!);
    expect(firstDay).toHaveAttribute('aria-checked', 'true');
    await waitFor(() =>
      expect(
        calls.some((c) => c.path === apiPaths.publicAvailability(SLUG) && c.search !== `?date=${DATE}`),
      ).toBe(true),
    );
    expect(screen.queryByTestId('selection-bar')).not.toBeInTheDocument();
  });

  it('a late booking can continue after midnight when the hall is open from 00:00 the next day', async () => {
    const NEXT = '2030-01-16';
    const { calls } = mockApi(
      baseRoutes({
        availability: ({ url }) => {
          const date = url.searchParams.get('date');
          const slots =
            date === DATE ? makeSlots('20:00', '24:00') : makeSlots('00:00', '03:00', { date: NEXT });
          return json({ date, timezone: 'Europe/Moscow', halls: [hallAvailability(HALL_ID, slots)] });
        },
      }),
    );
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText('После полуночи (следующий день)')).toBeInTheDocument();
    expect(calls.some((c) => c.search === `?date=${NEXT}`)).toBe(true);
    // 23:30 + 1 h is startable now (ends 00:30)
    expect(await slot('23:30')).toHaveAttribute('data-state', 'startable');

    await user.click(await slot('23:00'));
    await user.click(await slot('00:30'));
    const bar = await screen.findByTestId('selection-bar');
    expect(bar).toHaveTextContent('23:00–01:00 · 2 ч');
    await user.click(within(bar).getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    await within(drawer).findByTestId('price-breakdown');
    const quote = calls.find((c) => c.path === apiPaths.publicQuote(SLUG));
    expect(quote?.body).toEqual({ hall_id: HALL_ID, starts_at: at('23:00'), ends_at: at('01:00', NEXT) });
  });

  it('switching to a closed hall shows an empty state', async () => {
    mockApi(baseRoutes());
    const user = userEvent.setup();
    renderPage();
    await slot('09:00');
    await user.click(screen.getByRole('radio', { name: /Малый зал/ }));
    expect(await screen.findByText(/В этот день зал не работает/)).toBeInTheDocument();
  });

  it('guest: selection → live quote → inline phone login → confirm → success', async () => {
    const { calls } = mockApi(baseRoutes());
    const user = userEvent.setup();
    renderPage();

    const bar = await selectTenToNoon(user);
    await user.click(await slot('11:30')); // busy 11:00 in between → new selection from 11:30
    expect(bar).toHaveTextContent('11:30–12:30 · 1 ч');
    await user.click(await slot('10:00'));
    await user.click(await slot('10:30'));
    expect(screen.getByTestId('selection-bar')).toHaveTextContent(`≈ ${formatRub(150000)}`);
    await user.click(within(screen.getByTestId('selection-bar')).getByRole('button', { name: 'Продолжить' }));

    const drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByTestId('price-breakdown')).toBeInTheDocument();
    expect(within(drawer).getByTestId('total')).toHaveTextContent(formatRub(150000));
    expect(within(drawer).getByText('Войдите, чтобы забронировать')).toBeInTheDocument();

    const quote = calls.find((c) => c.path === apiPaths.publicQuote(SLUG));
    expect(quote?.body).toEqual({ hall_id: HALL_ID, starts_at: at('10:00'), ends_at: at('11:00') });

    await user.type(within(drawer).getByLabelText(/Номер телефона/), '+79990000001');
    await user.click(within(drawer).getByRole('button', { name: 'Получить код' }));
    expect(await within(drawer).findByText(/введите 0000/)).toBeInTheDocument();
    await user.keyboard('0000');

    const confirm = await within(drawer).findByRole('button', { name: /Забронировать за/ });
    expect(screen.getByTestId('duration')).toHaveTextContent('1 ч');
    await user.click(confirm);

    expect(await screen.findByTestId('booking-success')).toHaveTextContent('Зал забронирован');
    const create = calls.find((c) => c.method === 'POST' && c.path === apiPaths.publicBookings(SLUG));
    expect(create?.body).toEqual({
      hall_id: HALL_ID,
      starts_at: at('10:00'),
      ends_at: at('11:00'),
      comment: null,
    });
    expect(screen.getByRole('link', { name: 'Мои бронирования' })).toHaveAttribute('href', '/me');
    // Booked well before the 24 h deadline: the general rule, no «can't cancel» warning.
    expect(screen.queryByTestId('no-online-cancel')).not.toBeInTheDocument();
  });

  it('warns before confirming when the booking is already inside the cancel-policy window', async () => {
    // A policy longer than the time left until DATE: the online-cancel deadline has already passed.
    const routes = baseRoutes();
    routes[0] = {
      method: 'GET',
      path: apiPaths.publicBusiness(SLUG),
      handler: () => json(business({ cancel_policy_hours: 100_000 })),
    };
    setToken('session-token');
    mockApi(routes);
    const user = userEvent.setup();
    renderPage();
    const bar = await selectTenToNoon(user);
    await user.click(within(bar).getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByTestId('no-online-cancel')).toHaveTextContent(
      'эту бронь нельзя будет отменить онлайн',
    );
    expect(within(drawer).queryByText(/Отменить бронирование можно не позднее/)).not.toBeInTheDocument();
    await user.click(await within(drawer).findByRole('button', { name: /Забронировать/ }));
    expect(await screen.findByTestId('booking-success')).toHaveTextContent('Отменить его онлайн уже нельзя');
  });

  it('signed-in user: duration stepper, promo code, comment and confirm', async () => {
    setToken('tkn');
    const { calls } = mockApi(baseRoutes());
    const user = userEvent.setup();
    renderPage();

    await user.click(await slot('09:00'));
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    const plus = within(drawer).getByRole('button', { name: 'Увеличить длительность' });
    const minus = within(drawer).getByRole('button', { name: 'Уменьшить длительность' });
    expect(minus).toBeDisabled();
    await user.click(plus);
    await user.click(plus);
    expect(within(drawer).getByTestId('duration')).toHaveTextContent('2 ч');
    expect(plus).toBeDisabled(); // 11:00 is busy
    expect(within(drawer).getByText(/продлить нельзя/)).toBeInTheDocument();
    await waitFor(() => expect(within(drawer).getByTestId('total')).toHaveTextContent(formatRub(300000)));

    await user.type(within(drawer).getByLabelText('Промокод'), 'sale10');
    await user.click(within(drawer).getByRole('button', { name: 'Применить' }));
    await waitFor(() => expect(within(drawer).getByTestId('total')).toHaveTextContent(formatRub(270000)));
    expect(within(drawer).getByText(/Промокод SALE10/)).toBeInTheDocument();

    await user.type(within(drawer).getByLabelText('Комментарий'), 'Нужна колонка');
    await user.click(within(drawer).getByRole('button', { name: /Забронировать/ }));
    await screen.findByTestId('booking-success');
    const create = calls.find((c) => c.method === 'POST' && c.path === apiPaths.publicBookings(SLUG));
    expect(create?.body).toEqual({
      hall_id: HALL_ID,
      starts_at: at('09:00'),
      ends_at: at('11:00'),
      comment: 'Нужна колонка',
      promo_code: 'SALE10',
    });
  });

  it('several locations: every hall card says where it is, and so does the success screen', async () => {
    const LOC1 = '44444444-4444-4444-8444-444444444444';
    const LOC2 = '77777777-7777-4777-8777-777777777777';
    const base = business();
    const twoLocations = business({
      locations: [
        { id: LOC1, name: 'Основная', address: 'ул. Тестовая, 1' },
        { id: LOC2, name: 'Вторая локация', address: 'ул. 1' },
      ],
      halls: base.halls.map((h) => (h.id === HALL2_ID ? { ...h, location_id: LOC2 } : h)),
    });
    setToken('tkn');
    mockApi(
      baseRoutes().map((r) =>
        r.path === apiPaths.publicBusiness(SLUG) ? { ...r, handler: () => json(twoLocations) } : r,
      ),
    );
    const user = userEvent.setup();
    renderPage();
    const halls = await screen.findByRole('radiogroup', { name: 'Зал' });
    const big = within(halls).getByRole('radio', { name: /Большой зал/ });
    const small = within(halls).getByRole('radio', { name: /Малый зал/ });
    expect(within(big).getByTestId('hall-location')).toHaveTextContent('Основная, ул. Тестовая, 1');
    expect(within(small).getByTestId('hall-location')).toHaveTextContent('Вторая локация, ул. 1');

    await user.click(await slot('09:00'));
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    await user.click(await within(drawer).findByRole('button', { name: /Забронировать/ }));
    expect(await screen.findByTestId('success-location')).toHaveTextContent('Основная, ул. Тестовая, 1');
  });

  it('one location: hall cards do not repeat the address; long names are not clipped', async () => {
    const long = 'Студия звукозаписи с панорамными окнами';
    const base = business();
    mockApi(
      baseRoutes().map((r) =>
        r.path === apiPaths.publicBusiness(SLUG)
          ? {
              ...r,
              handler: () =>
                json({
                  ...base,
                  halls: base.halls.map((h) => (h.id === HALL_ID ? { ...h, name: long } : h)),
                }),
            }
          : r,
      ),
    );
    renderPage();
    const halls = await screen.findByRole('radiogroup', { name: 'Зал' });
    expect(within(halls).queryByTestId('hall-location')).not.toBeInTheDocument();
    const name = within(halls).getByText(long);
    expect(name).not.toHaveAttribute('data-line-clamp');
    expect(name.className).not.toMatch(/truncate|lineClamp/i);
    const badge = await within(halls).findByText('Есть время');
    expect((badge.closest('.mantine-Badge-root') as HTMLElement).style.flexShrink).toBe('0');
  });

  it('invalid promo code shows the server message and keeps the price', async () => {
    setToken('tkn');
    mockApi(baseRoutes());
    const user = userEvent.setup();
    renderPage();
    await user.click(await slot('09:00'));
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    await user.type(within(drawer).getByLabelText('Промокод'), 'NOPE');
    await user.click(within(drawer).getByRole('button', { name: 'Применить' }));
    expect(await within(drawer).findByText('Промокод не найден')).toBeInTheDocument();
    expect(within(drawer).getByTestId('total')).toHaveTextContent(formatRub(150000));
  });

  it('a rejected promo code is never sent: booking is blocked until the field is fixed or cleared', async () => {
    setToken('tkn');
    const { calls } = mockApi(baseRoutes());
    const user = userEvent.setup();
    renderPage();
    await user.click(await slot('09:00'));
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    const field = within(drawer).getByLabelText('Промокод');
    await user.type(field, 'NOPE');
    // Typed but not applied: booking would silently ignore it, so it is blocked with a hint.
    expect(within(drawer).getByRole('button', { name: /Забронировать/ })).toBeDisabled();
    expect(within(drawer).getByTestId('promo-hint')).toHaveTextContent('Нажмите «Применить»');

    await user.click(within(drawer).getByRole('button', { name: 'Применить' }));
    expect(await within(drawer).findByText('Промокод не найден')).toBeInTheDocument();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    const submit = within(drawer).getByRole('button', { name: /Забронировать/ });
    expect(submit).toBeDisabled();
    expect(within(drawer).getByTestId('promo-hint')).toHaveTextContent('очистите промокод');
    await user.click(submit);
    expect(calls.filter((c) => c.method === 'POST' && c.path === apiPaths.publicBookings(SLUG))).toHaveLength(
      0,
    );

    // Clearing the field explicitly means «no promo»: booking goes through without a promo code.
    await user.clear(field);
    expect(field).not.toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(within(drawer).getByRole('button', { name: /Забронировать/ })).toBeEnabled());
    await user.click(within(drawer).getByRole('button', { name: /Забронировать/ }));
    await screen.findByTestId('booking-success');
    const bookings = calls.filter((c) => c.method === 'POST' && c.path === apiPaths.publicBookings(SLUG));
    expect(bookings).toHaveLength(1);
    expect(bookings[0]!.body).not.toHaveProperty('promo_code');
  });

  it('PROMO_INVALID on create keeps the error on the field and blocks a second silent full-price tap', async () => {
    setToken('tkn');
    const { calls } = mockApi(
      baseRoutes({ create: () => apiError(422, 'PROMO_INVALID', 'Промокод больше не действует') }),
    );
    const user = userEvent.setup();
    renderPage();
    await user.click(await slot('09:00'));
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    const field = within(drawer).getByLabelText('Промокод');
    await user.type(field, 'sale10');
    await user.click(within(drawer).getByRole('button', { name: 'Применить' }));
    await waitFor(() => expect(within(drawer).getByTestId('total')).toHaveTextContent(formatRub(135000)));
    await user.click(within(drawer).getByRole('button', { name: /Забронировать/ }));

    expect(await within(drawer).findByText('Промокод больше не действует')).toBeInTheDocument();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveValue('sale10');
    const submit = within(drawer).getByRole('button', { name: /Забронировать/ });
    expect(submit).toBeDisabled();
    await user.click(submit);
    expect(calls.filter((c) => c.method === 'POST' && c.path === apiPaths.publicBookings(SLUG))).toHaveLength(
      1,
    );
  });

  it('asks for a name when the account has none and sends it', async () => {
    setToken('tkn');
    const { calls } = mockApi(baseRoutes({ me: () => json({ ...ME, user: { ...ME.user, name: null } }) }));
    const user = userEvent.setup();
    renderPage();
    await user.click(await slot('09:00'));
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    const submit = await within(drawer).findByRole('button', { name: /Забронировать/ });
    expect(submit).toBeDisabled();
    await user.type(within(drawer).getByLabelText(/Ваше имя/), 'Ольга');
    await user.click(submit);
    await screen.findByTestId('booking-success');
    const create = calls.find((c) => c.method === 'POST' && c.path === apiPaths.publicBookings(SLUG));
    expect(create?.body).toMatchObject({ client_name: 'Ольга' });
  });

  it('slot taken meanwhile (409): tells the user, refreshes availability and drops the selection', async () => {
    setToken('tkn');
    let taken = false;
    const { calls } = mockApi(
      baseRoutes({
        create: () => {
          taken = true;
          return apiError(409, 'SLOT_TAKEN', 'Это время уже занято');
        },
        availability: () =>
          json({
            date: DATE,
            timezone: 'Europe/Moscow',
            halls: [
              hallAvailability(
                HALL_ID,
                makeSlots('09:00', '13:00', { unavailable: taken ? ['09:00', '09:30', '11:00'] : ['11:00'] }),
              ),
            ],
          }),
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await user.click(await slot('09:00'));
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    await user.click(await within(drawer).findByRole('button', { name: /Забронировать/ }));

    expect(await screen.findByText('Время уже занято')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('selection-bar')).not.toBeInTheDocument());
    await waitFor(async () => expect(await slot('09:00')).toBeDisabled());
    expect(calls.filter((c) => c.path === apiPaths.publicAvailability(SLUG)).length).toBeGreaterThanOrEqual(
      2,
    );
    expect(screen.queryByTestId('booking-success')).not.toBeInTheDocument();
  });

  it('other booking errors are shown inside the form', async () => {
    setToken('tkn');
    mockApi(baseRoutes({ create: () => apiError(422, 'OUTSIDE_WORKING_HOURS', 'Зал в это время закрыт') }));
    const user = userEvent.setup();
    renderPage();
    await user.click(await slot('09:00'));
    await user.click(screen.getByRole('button', { name: 'Продолжить' }));
    const drawer = await screen.findByRole('dialog');
    await user.click(await within(drawer).findByRole('button', { name: /Забронировать/ }));
    expect(await within(drawer).findByText('Зал в это время закрыт')).toBeInTheDocument();
  });

  it('unknown slug → friendly 404', async () => {
    mockApi([
      {
        method: 'GET',
        path: apiPaths.publicBusiness('nope'),
        handler: () => apiError(404, 'NOT_FOUND', 'Не найдено'),
      },
    ]);
    renderPage('/b/nope');
    expect(await screen.findByText('Страница не найдена')).toBeInTheDocument();
  });

  it('business without halls shows that online booking is unavailable', async () => {
    mockApi([
      { method: 'GET', path: apiPaths.publicBusiness(SLUG), handler: () => json(business({ halls: [] })) },
    ]);
    renderPage();
    expect(await screen.findByText(/нет открытых залов/)).toBeInTheDocument();
  });

  it('a date in the past in the URL falls back to today', async () => {
    const { calls } = mockApi(baseRoutes());
    renderPage(`/b/${SLUG}?date=2001-01-01`);
    await screen.findByRole('heading', { name: 'Студия Тест' });
    await waitFor(() => expect(calls.some((c) => c.path === apiPaths.publicAvailability(SLUG))).toBe(true));
    const call = calls.find((c) => c.path === apiPaths.publicAvailability(SLUG));
    expect(call?.search).not.toContain('2001-01-01');
  });
});
