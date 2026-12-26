import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Route, Routes, useLocation } from 'react-router-dom';
import { apiPaths, type CreateHallBody } from '@hb/shared';
import { renderWithProviders } from '../../test/render';
import { OnboardingPage } from '../OnboardingPage';
import { HallEditPage } from '../HallEditPage';
import { LoginPage } from '../LoginPage';
import { WorkingHoursEditor } from '../halls/WorkingHoursEditor';
import { presetSchedule, type WeekSchedule } from '../lib/workingHours';
import { apiError, mockApi, ok } from './mockApi';
import { BID, booking, business, hall, HALL_A, LOC } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname}</div>;
}

describe('OnboardingPage', () => {
  it('name → halls → hours preset → done with a copyable public link', async () => {
    const hallBodies: CreateHallBody[] = [];
    const api = mockApi({
      [`POST ${apiPaths.businesses}`]: () => ({
        status: 201,
        body: business({ name: 'Пируэт', slug: 'piruet' }),
      }),
      [`POST ${apiPaths.halls(BID)}`]: (req) => {
        hallBodies.push(req.body as CreateHallBody);
        return { status: 201, body: hall({ name: (req.body as CreateHallBody).name }) };
      },
    });
    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/admin/onboarding" element={<OnboardingPage />} />
        <Route path="*" element={<Where />} />
      </Routes>,
      { route: '/admin/onboarding' },
    );

    await user.click(screen.getByRole('button', { name: 'Далее' }));
    expect(await screen.findByText('Введите название')).toBeInTheDocument();
    await user.type(screen.getByLabelText(/Название студии/), 'Пируэт');
    // the error goes away as soon as the user types, not on the next «Далее»
    expect(screen.queryByText('Введите название')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Далее' }));

    // step 2: halls
    expect(await screen.findByLabelText('Название зала 1')).toHaveValue('Зал 1');
    await user.click(screen.getByRole('button', { name: 'Ещё зал' }));
    await user.clear(screen.getByLabelText('Название зала 2'));
    await user.type(screen.getByLabelText('Название зала 2'), 'Малый');
    await user.click(screen.getByRole('button', { name: 'Далее' }));

    // step 3: hours preset
    await user.click(await screen.findByLabelText(/Будни \/ выходные/));
    await user.click(screen.getByRole('button', { name: 'Создать' }));

    expect(await screen.findByText(/принимает бронирования/)).toBeInTheDocument();
    expect(screen.getByDisplayValue(`${window.location.origin}/b/piruet`)).toBeInTheDocument();
    expect(api.callsTo('POST', apiPaths.businesses)[0]!.body).toEqual({
      name: 'Пируэт',
      timezone: 'Europe/Moscow',
    });
    expect(hallBodies.map((h) => h.name)).toEqual(['Зал 1', 'Малый']);
    expect(hallBodies[0]!.base_price_per_hour).toBe(150_000);
    expect(hallBodies[1]!.working_hours).toEqual(
      expect.arrayContaining([
        { weekday: 1, opens_at: '09:00', closes_at: '23:00' },
        { weekday: 6, opens_at: '10:00', closes_at: '22:00' },
      ]),
    );

    await user.click(screen.getByRole('button', { name: 'Перейти в календарь' }));
    expect(await screen.findByTestId('where')).toHaveTextContent(`/admin/${BID}/calendar`);
  });

  it('halls step: «Укажите цену» is shown on the price input and goes away once the price is filled', async () => {
    mockApi({});
    const user = userEvent.setup();
    renderWithProviders(<OnboardingPage />);
    await user.type(screen.getByLabelText(/Название студии/), 'Студия');
    await user.click(screen.getByRole('button', { name: 'Далее' }));

    const price = await screen.findByLabelText('Цена зала 1');
    const name = screen.getByLabelText('Название зала 1');
    await user.clear(price);
    await user.click(screen.getByRole('button', { name: 'Далее' }));
    expect(await screen.findByText('Укажите цену')).toBeInTheDocument();
    expect(price).toHaveAttribute('aria-invalid', 'true');
    expect(name).not.toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Название зала 1')).toBeInTheDocument(); // still on the halls step

    await user.type(price, '1500');
    await waitFor(() => expect(screen.queryByText('Укажите цену')).not.toBeInTheDocument());
    expect(price).not.toHaveAttribute('aria-invalid', 'true');
    await user.click(screen.getByRole('button', { name: 'Ещё зал' }));
    expect(screen.queryByText('Укажите цену')).not.toBeInTheDocument();
  });

  it('a taken custom link address is reported on step 1, before moving on', async () => {
    const api = mockApi({
      [`GET ${apiPaths.slugCheck}`]: (req) =>
        ok({ slug: req.query.get('slug'), valid: true, available: req.query.get('slug') !== 'ipanema-demo' }),
    });
    const user = userEvent.setup();
    renderWithProviders(<OnboardingPage />);
    await user.type(screen.getByLabelText(/Название студии/), 'Дубль слага');
    await user.click(screen.getByRole('button', { name: 'Задать адрес публичной ссылки вручную' }));
    const slugInput = screen.getByLabelText(/Адрес ссылки/);
    await user.type(slugInput, 'ipanema-demo');
    await user.click(screen.getByRole('button', { name: 'Далее' }));
    expect(await screen.findByText('Адрес /b/ipanema-demo уже занят — выберите другой')).toBeInTheDocument();
    expect(slugInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByLabelText('Название зала 1')).not.toBeInTheDocument(); // still on step 1
    expect(api.callsTo('GET', apiPaths.slugCheck)[0]!.query.get('slug')).toBe('ipanema-demo');

    // Editing the address clears the error; a free one lets the wizard continue.
    await user.clear(slugInput);
    expect(screen.queryByText(/уже занят/)).not.toBeInTheDocument();
    await user.type(slugInput, 'dubl-sluga');
    await user.click(screen.getByRole('button', { name: 'Далее' }));
    expect(await screen.findByLabelText('Название зала 1')).toBeInTheDocument();
  });

  it('409 SLUG_TAKEN on «Создать» brings the user back to step 1 with the error on the address field', async () => {
    mockApi({
      [`GET ${apiPaths.slugCheck}`]: (req) =>
        ok({ slug: req.query.get('slug'), valid: true, available: true }),
      [`POST ${apiPaths.businesses}`]: () => apiError(409, 'SLUG_TAKEN', 'Этот адрес уже занят'),
    });
    const user = userEvent.setup();
    renderWithProviders(<OnboardingPage />);
    await user.type(screen.getByLabelText(/Название студии/), 'Гонка');
    await user.click(screen.getByRole('button', { name: 'Задать адрес публичной ссылки вручную' }));
    await user.type(screen.getByLabelText(/Адрес ссылки/), 'race-slug');
    await user.click(screen.getByRole('button', { name: 'Далее' }));
    await user.click(await screen.findByRole('button', { name: 'Далее' }));
    await user.click(await screen.findByRole('button', { name: 'Создать' }));

    expect(await screen.findByText('Адрес /b/race-slug уже занят — выберите другой')).toBeInTheDocument();
    expect(screen.getByLabelText(/Адрес ссылки/)).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('Не удалось завершить настройку')).not.toBeInTheDocument();
  });

  it('a retry after a partial failure does not create the business twice', async () => {
    let hallCalls = 0;
    const api = mockApi({
      [`POST ${apiPaths.businesses}`]: () => ({ status: 201, body: business() }),
      [`POST ${apiPaths.halls(BID)}`]: () => {
        hallCalls += 1;
        return hallCalls === 1 ? apiError(500, 'INTERNAL', 'Сбой') : { status: 201, body: hall() };
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<OnboardingPage />);
    await user.type(screen.getByLabelText(/Название студии/), 'Студия');
    await user.click(screen.getByRole('button', { name: 'Далее' }));
    await user.click(await screen.findByRole('button', { name: 'Далее' }));
    await user.click(await screen.findByRole('button', { name: 'Создать' }));
    expect(await screen.findByText(/Бизнес уже создан/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Создать' }));
    expect(await screen.findByText(/принимает бронирования/)).toBeInTheDocument();
    expect(api.callsTo('POST', apiPaths.businesses)).toHaveLength(1);
    expect(hallCalls).toBe(2);
  });
});

describe('WorkingHoursEditor', () => {
  function Harness({ initial }: { initial: WeekSchedule }) {
    const [v, setV] = useState(initial);
    return (
      <>
        <WorkingHoursEditor value={v} onChange={setV} />
        <pre data-testid="value">{JSON.stringify(v)}</pre>
      </>
    );
  }
  const value = () => JSON.parse(screen.getByTestId('value').textContent!) as WeekSchedule;

  it('toggles days, adds intervals, copies to all days, applies presets and flags overlaps', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Harness initial={presetSchedule('daily-9-23')} />);
    await user.click(screen.getByLabelText('Воскресенье: открыт'));
    expect(value()[6]).toEqual([]);
    expect(within(screen.getByTestId('weekday-7')).getByText('Выходной')).toBeInTheDocument();

    await user.click(screen.getByLabelText('Добавить интервал: Понедельник'));
    // suggested interval starts after 23:00 → overlaps-free 23:00–24:00
    expect(value()[0]).toEqual([
      { opens_at: '09:00', closes_at: '23:00' },
      { opens_at: '23:00', closes_at: '24:00' },
    ]);
    await user.click(screen.getByLabelText('Добавить интервал: Понедельник'));
    expect(
      within(screen.getByTestId('weekday-1')).getByText('Интервал пересекается с другим'),
    ).toBeInTheDocument();

    await user.click(screen.getByLabelText('Скопировать Понедельник на все дни'));
    expect(value().every((d) => d.length === 3)).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Будни / выходные' }));
    expect(value()[5]).toEqual([{ opens_at: '10:00', closes_at: '22:00' }]);
  });

  it('mobile layout: day actions sit on the toggle line, interval rows may wrap', () => {
    renderWithProviders(<Harness initial={presetSchedule('daily-9-23')} />);
    const header = screen.getByTestId('weekday-1-header');
    // «+» and «копировать» are on the same line as the day switch, not after the intervals
    expect(within(header).getByLabelText('Понедельник: открыт')).toBeInTheDocument();
    expect(within(header).getByLabelText('Добавить интервал: Понедельник')).toBeInTheDocument();
    expect(within(header).getByLabelText('Скопировать Понедельник на все дни')).toBeInTheDocument();
    expect(within(header).queryByRole('textbox', { name: 'Пн открытие 1' })).not.toBeInTheDocument();
    // interval rows (selects + trash) are allowed to wrap on narrow screens
    const row = screen
      .getByRole('textbox', { name: 'Пн открытие 1' })
      .closest('.mantine-Group-root') as HTMLElement;
    expect(row.getAttribute('style') ?? '').not.toMatch(/--group-wrap:\s*nowrap/);
  });
});

describe('HallEditPage', () => {
  function renderHall(id: string) {
    renderWithProviders(
      <Routes>
        <Route path="/admin/:bid/halls/:hallId" element={<HallEditPage />} />
        <Route path="*" element={<Where />} />
      </Routes>,
      { route: `/admin/${BID}/halls/${id}` },
    );
  }

  it('creates a hall with working hours and validates the form', async () => {
    const api = mockApi({
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [] }),
      [`GET ${apiPaths.locations(BID)}`]: () =>
        ok({ items: [{ id: LOC, name: 'Основная', address: null, halls_count: 0 }] }),
      [`POST ${apiPaths.halls(BID)}`]: (req) => ({
        status: 201,
        body: hall({ name: (req.body as CreateHallBody).name }),
      }),
    });
    const user = userEvent.setup();
    renderHall('new');
    // the submit button lives in the sticky bar at the bottom of the page
    const saveBar = await screen.findByTestId('hall-save-bar');
    expect(saveBar).toHaveStyle({ position: 'sticky' });
    expect(within(saveBar).getByRole('button', { name: 'Создать зал' })).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Создать зал' }));
    expect(await screen.findByText('Укажите название зала')).toBeInTheDocument();
    expect(api.callsTo('POST', apiPaths.halls(BID))).toHaveLength(0);

    await user.type(screen.getByLabelText(/Название/), 'Зеркальный');
    await user.click(screen.getByLabelText('Суббота: открыт'));
    await user.click(screen.getByRole('button', { name: 'Создать зал' }));
    await waitFor(() => expect(api.callsTo('POST', apiPaths.halls(BID))).toHaveLength(1));
    const body = api.callsTo('POST', apiPaths.halls(BID))[0]!.body as CreateHallBody;
    expect(body).toMatchObject({
      name: 'Зеркальный',
      location_id: LOC,
      base_price_per_hour: 150_000,
      slot_step_min: 30,
    });
    expect(body.working_hours).toHaveLength(6);
    expect(body.working_hours!.some((w) => w.weekday === 6)).toBe(false);
    expect(await screen.findByTestId('where')).toHaveTextContent(`/admin/${BID}/halls`);
  });

  it('edits an existing hall: PATCH fields, PUT hours only when changed', async () => {
    const api = mockApi({
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall()] }),
      [`GET ${apiPaths.locations(BID)}`]: () => ok({ items: [] }),
      [`PATCH ${apiPaths.hall(BID, HALL_A)}`]: () => ok(hall()),
      [`PUT ${apiPaths.hallWorkingHours(BID, HALL_A)}`]: (req) =>
        ok({ hall_id: HALL_A, ...(req.body as object) }),
    });
    const user = userEvent.setup();
    renderHall(HALL_A);
    const name = await screen.findByLabelText(/Название/);
    expect(name).toHaveValue('Большой зал');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.callsTo('PATCH', apiPaths.hall(BID, HALL_A))).toHaveLength(1));
    expect(api.callsTo('PUT', apiPaths.hallWorkingHours(BID, HALL_A))).toHaveLength(0);

    await user.click(screen.getByLabelText('Понедельник: открыт'));
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.callsTo('PUT', apiPaths.hallWorkingHours(BID, HALL_A))).toHaveLength(1));
    const put = api.callsTo('PUT', apiPaths.hallWorkingHours(BID, HALL_A))[0]!.body as {
      intervals: unknown[];
    };
    expect(put.intervals).toHaveLength(6);
  });

  it('deactivating a hall with upcoming bookings warns first and saves only after confirmation', async () => {
    const soon = new Date(Date.now() + 3_600_000);
    const upcoming = booking({
      starts_at: soon.toISOString(),
      ends_at: new Date(soon.getTime() + 3_600_000).toISOString(),
    });
    const cancelled = booking({
      starts_at: upcoming.starts_at,
      ends_at: upcoming.ends_at,
      status: 'cancelled',
    });
    const api = mockApi({
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall()] }),
      [`GET ${apiPaths.locations(BID)}`]: () => ok({ items: [] }),
      [`GET ${apiPaths.bookings(BID)}`]: () => ok({ items: [upcoming, cancelled] }),
      [`PATCH ${apiPaths.hall(BID, HALL_A)}`]: () => ok(hall({ is_active: false })),
    });
    const user = userEvent.setup();
    renderHall(HALL_A);
    await user.click(await screen.findByLabelText(/Активен/));
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('deactivate-warning')).toHaveTextContent(
      'В зале 1 предстоящее бронирование (на 90 дней вперёд) — оно сохранится',
    );
    const list = api.callsTo('GET', apiPaths.bookings(BID))[0]!;
    expect(list.query.get('hall_id')).toBe(HALL_A);
    expect(api.callsTo('PATCH', apiPaths.hall(BID, HALL_A))).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    expect(api.callsTo('PATCH', apiPaths.hall(BID, HALL_A))).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Выключить и сохранить' }),
    );
    await waitFor(() => expect(api.callsTo('PATCH', apiPaths.hall(BID, HALL_A))).toHaveLength(1));
    expect(api.callsTo('PATCH', apiPaths.hall(BID, HALL_A))[0]!.body).toMatchObject({ is_active: false });
  });

  it('deactivating a hall without upcoming bookings saves straight away', async () => {
    const api = mockApi({
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall()] }),
      [`GET ${apiPaths.locations(BID)}`]: () => ok({ items: [] }),
      [`GET ${apiPaths.bookings(BID)}`]: () => ok({ items: [] }),
      [`PATCH ${apiPaths.hall(BID, HALL_A)}`]: () => ok(hall({ is_active: false })),
    });
    const user = userEvent.setup();
    renderHall(HALL_A);
    await user.click(await screen.findByLabelText(/Активен/));
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.callsTo('PATCH', apiPaths.hall(BID, HALL_A))).toHaveLength(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('explains that a hall with bookings cannot be deleted', async () => {
    mockApi({
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall()] }),
      [`GET ${apiPaths.locations(BID)}`]: () => ok({ items: [] }),
      [`DELETE ${apiPaths.hall(BID, HALL_A)}`]: () => apiError(409, 'HAS_DEPENDENTS', 'Есть бронирования'),
    });
    const user = userEvent.setup();
    renderHall(HALL_A);
    await user.click(await screen.findByRole('button', { name: 'Удалить' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    expect(await screen.findByText(/вместо удаления выключите «Активен»/)).toBeInTheDocument();
  });
});

describe('LoginPage', () => {
  function renderLogin(route: string) {
    renderWithProviders(
      <Routes>
        <Route path="/admin/login" element={<LoginPage />} />
        <Route path="*" element={<Where />} />
      </Routes>,
      { route },
    );
  }
  const session = (isNew: boolean) => ({
    token: 't',
    expires_at: '2030-01-01T00:00:00Z',
    user: { id: BID, phone: '+79990000000', name: null },
    is_new_user: isNew,
  });

  it('new users go to onboarding', async () => {
    mockApi({
      [`POST ${apiPaths.otpRequest}`]: () => ok({ ok: true, dev_code_hint: '0000' }),
      [`POST ${apiPaths.otpVerify}`]: () => ok(session(true)),
      [`GET ${apiPaths.me}`]: () => ok({ user: session(true).user, memberships: [] }),
    });
    renderLogin('/admin/login?next=/admin/x/pricing');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Номер телефона/), '+79990000000');
    await user.click(screen.getByRole('button', { name: 'Получить код' }));
    const inputs = await screen.findAllByRole('textbox');
    await user.type(inputs[0]!, '0000');
    expect(await screen.findByTestId('where')).toHaveTextContent('/admin/onboarding');
  });

  it('the code step shows the number normalized (+7 …), not as typed', async () => {
    const api = mockApi({ [`POST ${apiPaths.otpRequest}`]: () => ok({ ok: true, dev_code_hint: '0000' }) });
    renderLogin('/admin/login');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Номер телефона/), '9993685397');
    await user.click(screen.getByRole('button', { name: 'Получить код' }));
    expect(await screen.findByText(/Код отправлен на \+7 999 368-53-97\./)).toBeInTheDocument();
    expect(api.callsTo('POST', apiPaths.otpRequest)).toHaveLength(1);
  });

  it('a sign-up limit refused at «Получить код» is shown on the phone step, never «Код отправлен»', async () => {
    mockApi({
      [`POST ${apiPaths.otpRequest}`]: () =>
        apiError(429, 'RATE_LIMITED', 'Слишком много новых аккаунтов с этого адреса. Повторите через 57 мин'),
    });
    renderLogin('/admin/login');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Номер телефона/), '9997293928');
    await user.click(screen.getByRole('button', { name: 'Получить код' }));
    expect(await screen.findByText(/Слишком много новых аккаунтов/)).toBeInTheDocument();
    expect(screen.queryByText(/Код отправлен/)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Номер телефона/)).toBeInTheDocument();
  });

  it('a 429 on verify locks the code input (retyping cannot help); «Изменить номер» starts over', async () => {
    const api = mockApi({
      [`POST ${apiPaths.otpRequest}`]: () => ok({ ok: true, dev_code_hint: '0000' }),
      [`POST ${apiPaths.otpVerify}`]: () =>
        apiError(429, 'RATE_LIMITED', 'Слишком много новых аккаунтов с этого адреса. Повторите через 57 мин'),
    });
    renderLogin('/admin/login');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Номер телефона/), '9997293928');
    await user.click(screen.getByRole('button', { name: 'Получить код' }));
    const inputs = await screen.findAllByRole('textbox');
    await user.type(inputs[0]!, '0000');
    expect(await screen.findByText(/Слишком много новых аккаунтов/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Войти' })).toBeDisabled();
    for (const input of screen.getAllByRole('textbox')) expect(input).toBeDisabled();
    expect(api.callsTo('POST', apiPaths.otpVerify)).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Изменить номер' }));
    expect(screen.getByLabelText(/Номер телефона/)).toBeInTheDocument();
    expect(screen.queryByText(/Слишком много новых аккаунтов/)).not.toBeInTheDocument();
  });

  it('rejects an invalid phone on the client without calling the API', async () => {
    const api = mockApi({ [`POST ${apiPaths.otpRequest}`]: () => ok({ ok: true, dev_code_hint: '0000' }) });
    renderLogin('/admin/login');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Номер телефона/), '123');
    await user.click(screen.getByRole('button', { name: 'Получить код' }));
    expect(await screen.findByText('Неверный номер телефона')).toBeInTheDocument();
    expect(api.callsTo('POST', apiPaths.otpRequest)).toHaveLength(0);
  });

  it('shows field details of a server VALIDATION_ERROR, not the bare title', async () => {
    mockApi({
      [`POST ${apiPaths.otpRequest}`]: () =>
        apiError(400, 'VALIDATION_ERROR', 'Ошибка валидации', [
          { path: '/phone', message: 'Номер не обслуживается' },
        ]),
    });
    renderLogin('/admin/login');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Номер телефона/), '+79990000000');
    await user.click(screen.getByRole('button', { name: 'Получить код' }));
    expect(await screen.findByText('Номер не обслуживается')).toBeInTheDocument();
    expect(screen.queryByText('Ошибка валидации')).not.toBeInTheDocument();
  });

  it('existing users go to the requested admin page, never to foreign URLs', async () => {
    mockApi({
      [`POST ${apiPaths.otpRequest}`]: () => ok({ ok: true, dev_code_hint: '0000' }),
      [`POST ${apiPaths.otpVerify}`]: () => ok(session(false)),
      [`GET ${apiPaths.me}`]: () => ok({ user: session(false).user, memberships: [] }),
    });
    renderLogin('/admin/login?next=//evil.example');
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Номер телефона/), '+79990000000');
    await user.click(screen.getByRole('button', { name: 'Получить код' }));
    const inputs = await screen.findAllByRole('textbox');
    await user.type(inputs[0]!, '0000');
    expect(await screen.findByTestId('where')).toHaveTextContent(/^\/admin$/);
  });
});
