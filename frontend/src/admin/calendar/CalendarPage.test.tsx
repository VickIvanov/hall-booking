import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { apiPaths, type BookingDto } from '@hb/shared';
import { dayjs } from '../../lib/dayjs';
import { renderWithProviders } from '../../test/render';
import { CalendarPage } from '../CalendarPage';
import { apiError, mockApi, ok } from '../test/mockApi';
import { BID, booking, breakdown, business, hall, HALL_A, HALL_B, LOC } from '../test/fixtures';

const DATE = '2030-01-07'; // Monday, far future → nothing is "past"

function setup(
  bookings: BookingDto[] = [],
  overrides: Record<string, Parameters<typeof mockApi>[0][string]> = {},
  query = '',
) {
  const halls = [hall(), hall({ id: HALL_B, name: 'Малый зал', slot_step_min: 60, working_hours: [] })];
  const api = mockApi({
    [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
    [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: halls }),
    [`GET ${apiPaths.locations(BID)}`]: () =>
      ok({ items: [{ id: LOC, name: 'Основная', address: null, halls_count: 2 }] }),
    [`GET ${apiPaths.bookings(BID)}`]: () => ok({ items: bookings }),
    [`POST ${apiPaths.adminQuote(BID)}`]: (req) => {
      const b = req.body as { hall_id: string; starts_at: string; ends_at: string };
      return ok({
        ...b,
        duration_min: 60,
        breakdown: breakdown(150_000),
        total: 150_000,
        promo_error: null,
        promo_error_reason: null,
      });
    },
    ...overrides,
  });
  renderWithProviders(
    <Routes>
      <Route path="/admin/:bid/calendar" element={<CalendarPage />} />
    </Routes>,
    { route: `/admin/${BID}/calendar?date=${DATE}${query}` },
  );
  return api;
}

afterEach(() => vi.unstubAllGlobals());

describe('CalendarPage', () => {
  it('shows halls as columns, bookings as blocks and closed halls as non-clickable', async () => {
    const api = setup([booking({ client_name: 'Мария', status: 'pending' })]);
    // hall names are column headers of the grid (the hall filter dropdown repeats them)
    const grid = await screen.findByTestId('day-grid');
    expect(await within(grid).findByText('Большой зал')).toBeInTheDocument();
    expect(within(grid).getByText('Малый зал')).toBeInTheDocument();
    const block = await screen.findByRole('button', { name: /Мария, 10:00–12:00/ });
    expect(block).toBeInTheDocument();

    const colA = screen.getByTestId(`hall-col-${HALL_A}`);
    const colB = screen.getByTestId(`hall-col-${HALL_B}`);
    // 09:00–23:00 in 30-min rows = 28 rows; 4 are busy (10:00–12:00); 09:30 (30 min before the booking) and
    // 22:30 (30 min before closing) cannot start a 1-hour booking → end-only, not clickable.
    expect(within(colA).getAllByRole('button', { name: /Забронировать/ })).toHaveLength(22);
    expect(within(colA).queryByRole('button', { name: 'Забронировать Большой зал в 09:30' })).toBeNull();
    expect(within(colA).queryByRole('button', { name: 'Забронировать Большой зал в 22:30' })).toBeNull();
    expect(colA.querySelectorAll('[data-state="end-only"]')).toHaveLength(2);
    expect(within(colB).queryAllByRole('button', { name: /Забронировать/ })).toHaveLength(0);
    expect(colA.querySelectorAll('[data-state="busy"]')).toHaveLength(4);

    // bookings are requested for the local day in the business timezone
    const req = api.callsTo('GET', apiPaths.bookings(BID))[0]!;
    expect(req.query.get('from')).toBe('2030-01-06T21:00:00.000Z');
    expect(req.query.get('to')).toBe('2030-01-07T21:00:00.000Z');
  });

  it('click on a free slot → modal with live quote → creates the booking', async () => {
    const created = booking();
    const api = setup([], { [`POST ${apiPaths.bookings(BID)}`]: () => ({ status: 201, body: created }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Забронировать Большой зал в 14:00' }));

    const dialog = await screen.findByRole('dialog');
    // quote is requested for 14:00–15:00 local (min duration preselected)
    await waitFor(() => expect(api.callsTo('POST', apiPaths.adminQuote(BID)).length).toBeGreaterThan(0));
    expect(api.callsTo('POST', apiPaths.adminQuote(BID)).at(-1)!.body).toEqual({
      hall_id: HALL_A,
      starts_at: '2030-01-07T11:00:00.000Z',
      ends_at: '2030-01-07T12:00:00.000Z',
    });
    expect(await within(dialog).findByTestId('price-total')).toHaveTextContent(/1\s500/);

    await user.click(within(dialog).getByRole('button', { name: 'Забронировать' }));
    expect(await within(dialog).findByText('Укажите телефон клиента')).toBeInTheDocument();
    expect(api.callsTo('POST', apiPaths.bookings(BID))).toHaveLength(0);

    await user.type(within(dialog).getByLabelText(/Телефон/), '8 999 123-45-67');
    await user.type(within(dialog).getByLabelText(/Имя/), 'Ольга');
    await user.click(within(dialog).getByRole('button', { name: 'Забронировать' }));

    await waitFor(() => expect(api.callsTo('POST', apiPaths.bookings(BID))).toHaveLength(1));
    expect(api.callsTo('POST', apiPaths.bookings(BID))[0]!.body).toEqual({
      hall_id: HALL_A,
      starts_at: '2030-01-07T11:00:00.000Z',
      ends_at: '2030-01-07T12:00:00.000Z',
      client_name: 'Ольга',
      client_phone: '8 999 123-45-67',
      comment: null,
      status: 'confirmed',
      payment_status: 'unpaid',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('status and payment switches are full-width and stacked so no option is clipped on phones', async () => {
    setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Забронировать Большой зал в 14:00' }));
    const dialog = await screen.findByRole('dialog');
    const block = within(dialog).getByTestId('status-payment');
    const controls = block.querySelectorAll('.mantine-SegmentedControl-root');
    expect(controls).toHaveLength(2);
    controls.forEach((c) => expect(c).toHaveAttribute('data-full-width', 'true'));
    expect(within(block).getByText('Ожидает')).toBeInTheDocument();
    expect(within(block).getByText('Оплачено')).toBeInTheDocument();
  });

  it('«+ Бронирование» opens a fresh form with a neutral hint, not an orange warning', async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByTestId('day-grid');
    await user.click(screen.getByRole('button', { name: 'Бронирование' }));
    const dialog = await screen.findByRole('dialog');
    const hint = await within(dialog).findByTestId('slot-problem');
    expect(hint).toHaveTextContent('Выберите время начала');
    expect(hint).toHaveAttribute('data-severity', 'hint');
  });

  it('shows a clear message when the slot was taken concurrently (409 SLOT_TAKEN)', async () => {
    setup([], {
      [`POST ${apiPaths.bookings(BID)}`]: () => apiError(409, 'SLOT_TAKEN', 'Это время уже занято'),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Забронировать Большой зал в 15:00' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Телефон/), '+79990000000');
    await user.type(within(dialog).getByLabelText(/Имя/), 'Ольга');
    await user.click(within(dialog).getByRole('button', { name: 'Забронировать' }));
    expect(await within(dialog).findByTestId('create-error')).toHaveTextContent('уже занято');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('booking drawer: payment status change sends the version; conflict is explained', async () => {
    const b = booking({ client_name: 'Мария', status: 'pending', version: 3 });
    const api = setup([b], {
      [`PATCH ${apiPaths.bookingPaymentStatus(BID, b.id)}`]: (req) =>
        ok({ ...b, payment_status: (req.body as { payment_status: 'paid' }).payment_status, version: 4 }),
      [`PATCH ${apiPaths.booking(BID, b.id)}`]: () =>
        apiError(409, 'VERSION_CONFLICT', 'conflict', { current_version: 5 }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Мария, 10:00–12:00/ }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Ожидает подтверждения')).toBeInTheDocument();
    // Same display format as the rest of the UI; the tel: link keeps E.164.
    const phone = within(drawer).getByTestId('drawer-phone');
    expect(phone).toHaveTextContent('+7 999 123-45-67');
    expect(phone).toHaveAttribute('href', 'tel:+79991234567');

    // Nothing was paid yet → «Возврат» is disabled and clicking it sends nothing.
    const refund = within(drawer).getByRole('radio', { name: 'Возврат' });
    expect(refund).toBeDisabled();
    await user.click(within(drawer).getByText('Возврат'));
    expect(api.callsTo('PATCH', apiPaths.bookingPaymentStatus(BID, b.id))).toHaveLength(0);

    await user.click(within(drawer).getByText('Оплачено'));
    // Once paid, a refund can be recorded.
    await waitFor(() => expect(within(drawer).getByRole('radio', { name: 'Возврат' })).toBeEnabled());
    await waitFor(() =>
      expect(api.callsTo('PATCH', apiPaths.bookingPaymentStatus(BID, b.id))).toHaveLength(1),
    );
    expect(api.callsTo('PATCH', apiPaths.bookingPaymentStatus(BID, b.id))[0]!.body).toEqual({
      payment_status: 'paid',
      version: 3,
    });

    // version 4 is now used for the next write
    await user.click(within(drawer).getByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(api.callsTo('PATCH', apiPaths.booking(BID, b.id))).toHaveLength(1));
    expect(api.callsTo('PATCH', apiPaths.booking(BID, b.id))[0]!.body).toEqual({
      status: 'confirmed',
      version: 4,
    });
    expect(await within(drawer).findByTestId('booking-error')).toHaveTextContent('изменили в другом месте');
  });

  it('move form quotes the new slot and shows the new price next to the old one', async () => {
    const b = booking({ client_name: 'Вера', version: 1 });
    const api = setup([b], {
      [`POST ${apiPaths.adminQuote(BID)}`]: (req) => {
        const body = req.body as { hall_id: string; starts_at: string; ends_at: string };
        return ok({
          ...body,
          duration_min: 120,
          breakdown: breakdown(450_000),
          total: 450_000,
          promo_error: null,
          promo_error_reason: null,
        });
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Вера, 10:00–12:00/ }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getAllByText(/3\s000/).length).toBeGreaterThan(0);
    await user.click(within(drawer).getByRole('button', { name: 'Перенести' }));
    const quoteRow = await within(drawer).findByTestId('move-quote');
    await waitFor(() => expect(quoteRow).toHaveTextContent(/Новая стоимость:\s*4\s500/));
    expect(quoteRow).toHaveTextContent(/было 3\s000/);
    expect(api.callsTo('POST', apiPaths.adminQuote(BID)).at(-1)!.body).toEqual({
      hall_id: HALL_A,
      starts_at: '2030-01-07T07:00:00.000Z',
      ends_at: '2030-01-07T09:00:00.000Z',
    });
    // the breakdown below shows the new price, not the stale one
    expect(within(drawer).getByTestId('move-breakdown')).toHaveTextContent(/4\s500/);
    expect(within(drawer).getByTestId('move-breakdown')).not.toHaveTextContent(/3\s000/);
  });

  it('move form: the date picker does not offer days before today (business timezone)', async () => {
    const today = dayjs().tz('Europe/Moscow');
    const date = today.format('YYYY-MM-DD');
    // A booking today at 23:00–23:30 Moscow time, so «Перенести» opens on the current month.
    const b = booking({
      client_name: 'Сегодня',
      starts_at: dayjs.tz(`${date} 23:00`, 'Europe/Moscow').toISOString(),
      ends_at: dayjs.tz(`${date} 23:30`, 'Europe/Moscow').toISOString(),
    });
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall()] }),
      [`GET ${apiPaths.locations(BID)}`]: () =>
        ok({ items: [{ id: LOC, name: 'Основная', address: null, halls_count: 1 }] }),
      [`GET ${apiPaths.bookings(BID)}`]: () => ok({ items: [b] }),
      [`POST ${apiPaths.adminQuote(BID)}`]: (req) =>
        ok({
          ...(req.body as object),
          duration_min: 30,
          breakdown: breakdown(75_000),
          total: 75_000,
          promo_error: null,
          promo_error_reason: null,
        }),
    });
    renderWithProviders(
      <Routes>
        <Route path="/admin/:bid/calendar" element={<CalendarPage />} />
      </Routes>,
      { route: `/admin/${BID}/calendar?date=${date}` },
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Сегодня, 23:00–23:30/ }));
    const drawer = await screen.findByRole('dialog');
    await user.click(within(drawer).getByRole('button', { name: 'Перенести' }));
    // the move form's date field (its button shows the selected date)
    await user.click(within(drawer).getByText(today.format('dd, D MMMM YYYY')));
    const days = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>('.mantine-DatePickerInput-day')];
      expect(found.length).toBeGreaterThan(27);
      return found;
    });
    const inMonth = (n: number) =>
      days.find((el) => el.textContent === String(n) && !el.hasAttribute('data-outside'))!;
    expect(inMonth(today.date())).not.toBeDisabled();
    if (today.date() > 1) expect(inMonth(today.date() - 1)).toBeDisabled();
    if (today.date() < today.daysInMonth()) expect(inMonth(today.date() + 1)).not.toBeDisabled();
  });

  it('cancel asks for confirmation and sends reason + version', async () => {
    const b = booking({ client_name: 'Пётр', version: 2 });
    const api = setup([b], {
      [`POST ${apiPaths.bookingCancel(BID, b.id)}`]: () =>
        ok({
          ...b,
          status: 'cancelled',
          cancelled_at: '2029-12-02T00:00:00Z',
          cancelled_by: 'admin',
          version: 3,
        }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Пётр/ }));
    const drawer = await screen.findByRole('dialog');
    await user.click(within(drawer).getByRole('button', { name: 'Отменить бронирование' }));
    const confirm = await screen.findByRole('dialog', { name: 'Отменить бронирование?' });
    await user.type(within(confirm).getByLabelText(/Причина/), 'Клиент заболел');
    await user.click(within(confirm).getByRole('button', { name: 'Отменить бронирование' }));
    await waitFor(() => expect(api.callsTo('POST', apiPaths.bookingCancel(BID, b.id))).toHaveLength(1));
    expect(api.callsTo('POST', apiPaths.bookingCancel(BID, b.id))[0]!.body).toEqual({
      version: 2,
      reason: 'Клиент заболел',
    });
    expect((await screen.findAllByText('Отменено')).length).toBeGreaterThan(0);
  });

  it('suggests adding a hall when there are none', async () => {
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [] }),
      [`GET ${apiPaths.locations(BID)}`]: () => ok({ items: [] }),
      [`GET ${apiPaths.bookings(BID)}`]: () => ok({ items: [] }),
    });
    renderWithProviders(
      <Routes>
        <Route path="/admin/:bid/calendar" element={<CalendarPage />} />
      </Routes>,
      { route: `/admin/${BID}/calendar` },
    );
    expect(await screen.findByText('Добавьте первый зал')).toBeInTheDocument();
  });

  it('date toolbar wraps on narrow screens instead of pushing «Сегодня» off-screen', async () => {
    setup();
    const nav = await screen.findByTestId('calendar-date-nav');
    expect(within(nav).getByRole('button', { name: 'Сегодня' })).toBeInTheDocument();
    expect(nav.getAttribute('style') ?? '').not.toMatch(/--group-wrap:\s*nowrap/);
  });

  it('hall filter narrows the columns, lives in the URL and is remembered per business', async () => {
    setup();
    const user = userEvent.setup();
    expect(await screen.findByTestId(`hall-col-${HALL_A}`)).toBeInTheDocument();
    expect(screen.getByTestId(`hall-col-${HALL_B}`)).toBeInTheDocument();
    await user.click(screen.getByRole('textbox', { name: 'Залы' }));
    await user.click(await screen.findByRole('option', { name: 'Малый зал' }));
    await waitFor(() => expect(screen.queryByTestId(`hall-col-${HALL_A}`)).not.toBeInTheDocument());
    expect(screen.getByTestId(`hall-col-${HALL_B}`)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(`hb.calendar-filter.${BID}`)!)).toEqual({
      locationId: null,
      hallIds: [HALL_B],
    });
  });

  it('opens with the hall filter from the URL', async () => {
    setup([], {}, `&halls=${HALL_B}`);
    expect(await screen.findByTestId(`hall-col-${HALL_B}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`hall-col-${HALL_A}`)).not.toBeInTheDocument();
  });

  it('an inactive hall with bookings keeps the hall filter and is marked «неактивен» in its column', async () => {
    const inactive = hall({ is_active: false });
    const halls = [inactive, hall({ id: HALL_B, name: 'Малый зал' })];
    setup([booking({ client_name: 'Остался' })], {
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: halls }),
    });
    const user = userEvent.setup();
    const colA = await screen.findByTestId(`hall-col-${HALL_A}`);
    expect(await screen.findByRole('button', { name: /Остался, 10:00–12:00/ })).toBeInTheDocument();
    expect(within(screen.getByTestId('day-grid')).getByTestId('hall-inactive')).toHaveTextContent(
      'неактивен',
    );
    expect(within(colA).queryAllByRole('button', { name: /Забронировать/ })).toHaveLength(0);
    // Only one hall is active, yet two columns are shown, so the filter stays.
    await user.click(screen.getByRole('textbox', { name: 'Залы' }));
    expect(await screen.findByRole('option', { name: 'Большой зал (неактивен)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Малый зал' })).toBeInTheDocument();
  });

  it('move to a hall where the time is taken names the conflicting booking; fields stack on phones', async () => {
    const b = booking({ client_name: 'Вера' });
    const other = booking({
      client_name: 'Чужая',
      hall_id: HALL_B,
      starts_at: '2030-01-07T07:00:00Z',
      ends_at: '2030-01-07T08:00:00Z',
    }); // 10:00–11:00 in Малый зал
    setup([b, other], {
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall(), hall({ id: HALL_B, name: 'Малый зал' })] }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Вера, 10:00–12:00/ }));
    const drawer = await screen.findByRole('dialog');
    await user.click(within(drawer).getByRole('button', { name: 'Перенести' }));
    await user.click(within(drawer).getByRole('textbox', { name: 'Зал' }));
    await user.click(await screen.findByRole('option', { name: 'Малый зал' }));
    expect(await within(drawer).findByTestId('slot-problem')).toHaveTextContent(
      'Это время занято бронированием 10:00–11:00',
    );
    expect(within(drawer).getByRole('textbox', { name: 'Начало' })).toHaveValue('10:00 — занято');
    // Начало / Длительность are a 1-column grid on phones (2 columns from xs up), so the option text is not clipped.
    const fields = within(drawer).getByTestId('slot-time-fields');
    expect(fields.className).toMatch(/SimpleGrid/);
  });
});
