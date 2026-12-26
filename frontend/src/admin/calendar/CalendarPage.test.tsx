import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { apiPaths, type BookingDto } from '@hb/shared';
import { renderWithProviders } from '../../test/render';
import { CalendarPage } from '../CalendarPage';
import { apiError, mockApi, ok } from '../test/mockApi';
import { BID, booking, breakdown, business, hall, HALL_A, HALL_B, LOC } from '../test/fixtures';

const DATE = '2030-01-07'; // Monday, far future → nothing is "past"

function setup(
  bookings: BookingDto[] = [],
  overrides: Record<string, Parameters<typeof mockApi>[0][string]> = {},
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
      return ok({ ...b, duration_min: 60, breakdown: breakdown(150_000), total: 150_000, promo_error: null });
    },
    ...overrides,
  });
  renderWithProviders(
    <Routes>
      <Route path="/admin/:bid/calendar" element={<CalendarPage />} />
    </Routes>,
    { route: `/admin/${BID}/calendar?date=${DATE}` },
  );
  return api;
}

afterEach(() => vi.unstubAllGlobals());

describe('CalendarPage', () => {
  it('shows halls as columns, bookings as blocks and closed halls as non-clickable', async () => {
    const api = setup([booking({ client_name: 'Мария', status: 'pending' })]);
    expect(await screen.findByText('Большой зал')).toBeInTheDocument();
    expect(screen.getByText('Малый зал')).toBeInTheDocument();
    const block = await screen.findByRole('button', { name: /Мария, 10:00–12:00/ });
    expect(block).toBeInTheDocument();

    const colA = screen.getByTestId(`hall-col-${HALL_A}`);
    const colB = screen.getByTestId(`hall-col-${HALL_B}`);
    // 09:00–23:00 in 30-min rows = 28 rows; 4 are busy (10:00–12:00)
    expect(within(colA).getAllByRole('button', { name: /Забронировать/ })).toHaveLength(24);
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
    expect(within(drawer).getByText('+79991234567')).toBeInTheDocument();

    await user.click(within(drawer).getByText('Оплачено'));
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
});
