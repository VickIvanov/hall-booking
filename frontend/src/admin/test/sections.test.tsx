import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { apiPaths, type AnalyticsMetrics } from '@hb/shared';
import { renderWithProviders } from '../../test/render';
import { PricingPage } from '../PricingPage';
import { IntegrationsPage } from '../IntegrationsPage';
import { SettingsPage } from '../SettingsPage';
import { AnalyticsPage } from '../AnalyticsPage';
import { AdminLayout } from '../AdminLayout';
import { apiError, mockApi, ok } from './mockApi';
import { BID, breakdown, business, hall, HALL_A, LOC } from './fixtures';

const realMatchMedia = window.matchMedia;
afterEach(() => {
  vi.unstubAllGlobals();
  window.matchMedia = realMatchMedia;
});

/** Pretends the viewport is a phone (< sm): `max-width` media queries match. */
function phoneWidth() {
  window.matchMedia = (query: string) =>
    ({ ...realMatchMedia(query), matches: query.includes('max-width') }) as MediaQueryList;
}

const EP = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

function renderAt(path: string, element: React.ReactElement, route: string) {
  renderWithProviders(
    <Routes>
      <Route path={path} element={element} />
    </Routes>,
    { route },
  );
}

describe('PricingPage', () => {
  it('on phones tariff rules are cards with price and edit/delete actions, not a wide table', async () => {
    phoneWidth();
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall()] }),
      [`GET ${apiPaths.priceRules(BID)}`]: () =>
        ok({
          items: [
            {
              id: 'r1',
              hall_id: null,
              name: 'Вечер',
              weekdays: [1, 2, 3, 4, 5],
              time_from: '18:00',
              time_to: '23:00',
              price_per_hour: 200_000,
              priority: 3,
            },
          ],
        }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/pricing', <PricingPage />, `/admin/${BID}/pricing`);
    const card = await screen.findByTestId('rule-card');
    expect(card).toHaveTextContent('Вечер');
    expect(card).toHaveTextContent(/2\s000\s₽ \/ час/);
    expect(card).toHaveTextContent('Пн–Пт, 18:00–23:00 · приоритет 3');
    expect(within(card).getByRole('button', { name: 'Изменить тариф' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /Удалить/ })).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'Изменить тариф' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('rules: validation, create with weekday presets, price grid preview', async () => {
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall()] }),
      [`GET ${apiPaths.priceRules(BID)}`]: () =>
        ok({
          items: [
            {
              id: 'r1',
              hall_id: null,
              name: 'Вечер',
              weekdays: [1, 2, 3, 4, 5],
              time_from: '18:00',
              time_to: '23:00',
              price_per_hour: 200_000,
              priority: 0,
            },
          ],
        }),
      [`POST ${apiPaths.priceRules(BID)}`]: (req) => ({
        status: 201,
        body: { id: 'r2', ...(req.body as object) },
      }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/pricing', <PricingPage />, `/admin/${BID}/pricing`);
    expect(await screen.findByText('Вечер')).toBeInTheDocument();
    expect(screen.getByText('Пн–Пт')).toBeInTheDocument();
    expect(screen.getByText('Сетка цен: Большой зал')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Добавить тариф' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('Укажите цену')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Выходные' }));
    await user.type(within(dialog).getByLabelText(/Цена за час/), '2500');
    await user.type(within(dialog).getByLabelText(/Название/), 'Выходные');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.callsTo('POST', apiPaths.priceRules(BID))).toHaveLength(1));
    expect(api.callsTo('POST', apiPaths.priceRules(BID))[0]!.body).toEqual({
      name: 'Выходные',
      hall_id: null,
      weekdays: [6, 7],
      time_from: '18:00',
      time_to: '23:00',
      price_per_hour: 250_000,
      priority: 0,
    });
  });

  it('calculator asks the server for a quote and shows the breakdown, including promo errors', async () => {
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall()] }),
      [`POST ${apiPaths.adminQuote(BID)}`]: (req) => {
        const b = req.body as { promo_code?: string };
        return ok({
          hall_id: HALL_A,
          starts_at: 'x',
          ends_at: 'y',
          duration_min: 120,
          breakdown: breakdown(420_000),
          total: 420_000,
          promo_error: b.promo_code ? 'Промокод не найден' : null,
          promo_error_reason: b.promo_code ? 'not_found' : null,
        });
      },
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/pricing', <PricingPage />, `/admin/${BID}/pricing?tab=calculator`);
    expect(await screen.findByTestId('price-total')).toHaveTextContent(/4\s200/);
    const body = api.callsTo('POST', apiPaths.adminQuote(BID))[0]!.body as {
      starts_at: string;
      ends_at: string;
    };
    expect(new Date(body.ends_at).getTime() - new Date(body.starts_at).getTime()).toBe(120 * 60_000);
    expect(screen.getByTestId('quote-result')).not.toHaveAttribute('data-stale');
    expect(screen.queryByTestId('quote-loading')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Промокод'), 'nope');
    // Until the quote for the new inputs arrives, the old breakdown is dimmed and a loader is shown.
    expect(screen.getByTestId('quote-loading')).toBeInTheDocument();
    expect(screen.getByTestId('quote-result')).toHaveAttribute('data-stale', 'true');
    expect(await screen.findByText('Промокод не найден')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('quote-loading')).not.toBeInTheDocument());
    expect(screen.getByTestId('quote-result')).not.toHaveAttribute('data-stale');
  });

  it('promo codes: percent XOR amount and dates in business timezone', async () => {
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.halls(BID)}`]: () => ok({ items: [hall()] }),
      [`GET ${apiPaths.promoCodes(BID)}`]: () => ok({ items: [] }),
      [`POST ${apiPaths.promoCodes(BID)}`]: (req) => ({
        status: 201,
        body: { id: 'p', used_count: 0, ...(req.body as object) },
      }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/pricing', <PricingPage />, `/admin/${BID}/pricing?tab=promo`);
    expect(await screen.findByText('Промокодов нет')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Добавить промокод' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Код/), 'spring');
    await user.click(within(dialog).getByText('Сумма'));
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('Укажите сумму скидки')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/Скидка, ₽/), '500');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.callsTo('POST', apiPaths.promoCodes(BID))).toHaveLength(1));
    expect(api.callsTo('POST', apiPaths.promoCodes(BID))[0]!.body).toMatchObject({
      code: 'SPRING',
      percent: null,
      amount: 50_000,
      valid_from: null,
      valid_to: null,
      max_uses: null,
    });
  });
});

describe('IntegrationsPage', () => {
  const endpoint = {
    id: EP,
    name: 'amoCRM',
    url: 'http://mock-crm:4000/webhooks/hall-booking',
    event_types: ['booking.created', 'booking.updated', 'booking.cancelled'],
    is_active: true,
    secret_preview: 'whsec_ab12…',
    inbound_url: `http://localhost:8080/api/v1/integrations/inbound/${EP}`,
    created_at: '2029-01-01T00:00:00Z',
    updated_at: '2029-01-01T00:00:00Z',
  };

  it('endpoint card: reveal secret fills the signed curl example', async () => {
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.endpoints(BID)}`]: () => ok({ items: [endpoint] }),
      [`GET ${apiPaths.endpointSecret(BID, EP)}`]: () => ok({ ...endpoint, secret: 'whsec_full_secret' }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations`);
    expect(await screen.findByDisplayValue('whsec_ab12…')).toBeInTheDocument();
    expect(screen.getByDisplayValue(endpoint.inbound_url)).toBeInTheDocument();
    await user.click(screen.getByText('Пример входящего запроса (curl)'));
    expect(screen.getByText(/SECRET='<SECRET>'/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Показать секрет' }));
    expect(await screen.findByDisplayValue('whsec_full_secret')).toBeInTheDocument();
    expect(screen.getByText(/SECRET='whsec_full_secret'/)).toBeInTheDocument();
    expect(api.callsTo('GET', apiPaths.endpointSecret(BID, EP))).toHaveLength(1);
  });

  it('create endpoint validates URL and events', async () => {
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.endpoints(BID)}`]: () => ok({ items: [] }),
      [`POST ${apiPaths.endpoints(BID)}`]: () => ({ status: 201, body: { ...endpoint, secret: 's' } }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations`);
    await user.click(await screen.findByRole('button', { name: 'Подключить систему' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/URL для вебхуков/), 'ftp://x');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText(/Нужен адрес вида/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Мок CRM (docker)' }));
    await user.click(within(dialog).getByLabelText(/Изменение/));
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.callsTo('POST', apiPaths.endpoints(BID))).toHaveLength(1));
    expect(api.callsTo('POST', apiPaths.endpoints(BID))[0]!.body).toEqual({
      name: 'amoCRM',
      url: 'http://mock-crm:4000/webhooks/hall-booking',
      event_types: ['booking.created', 'booking.cancelled'],
      is_active: true,
    });
  });

  it('connecting the mock CRM explains how to configure it with the new secret and endpoint id', async () => {
    const created = { ...endpoint, id: EP, secret: 'whsec_new_endpoint_secret' };
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.endpoints(BID)}`]: () => ok({ items: [] }),
      [`POST ${apiPaths.endpoints(BID)}`]: () => ({ status: 201, body: created }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations`);
    expect(await screen.findByText(/зарегистрируйте секрет и ID подключения в мок CRM/)).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Подключить систему' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Мок CRM (docker)' }));
    expect(within(dialog).getByText(/их нужно зарегистрировать в мок CRM/)).toBeInTheDocument();
    // locally the mock-CRM link points at :4000 and a new endpoint has no pre-filled URL
    expect(within(dialog).getByRole('link', { name: 'localhost:4000' })).toHaveAttribute(
      'href',
      'http://localhost:4000',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    const setup = await screen.findByTestId('mock-crm-setup');
    expect(within(setup).getByDisplayValue('whsec_new_endpoint_secret')).toBeInTheDocument();
    expect(within(setup).getByDisplayValue(EP)).toBeInTheDocument();
    expect(within(setup).getByRole('link', { name: 'localhost:4000' })).toHaveAttribute(
      'href',
      'http://localhost:4000',
    );
    expect(within(setup).getByText(/хранит подключения в памяти/)).toBeInTheDocument();
    // the one-click registration needs the mock on this origin (a deployment); locally only the manual steps
    expect(
      within(setup).queryByRole('button', { name: 'Зарегистрировать в мок CRM' }),
    ).not.toBeInTheDocument();
  });

  it('a non-mock endpoint does not show the mock CRM setup', async () => {
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.endpoints(BID)}`]: () => ok({ items: [] }),
      [`POST ${apiPaths.endpoints(BID)}`]: () => ({
        status: 201,
        body: { ...endpoint, url: 'https://crm.example.com/hook', secret: 's' },
      }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations`);
    await user.click(await screen.findByRole('button', { name: 'Подключить систему' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/URL для вебхуков/), 'https://crm.example.com/hook');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByTestId('mock-crm-setup')).not.toBeInTheDocument();
  });

  it('existing mock CRM endpoint card links to the setup instructions with the revealed secret', async () => {
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.endpoints(BID)}`]: () => ok({ items: [endpoint] }),
      [`GET ${apiPaths.endpointSecret(BID, EP)}`]: () => ok({ ...endpoint, secret: 'whsec_full_secret' }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations`);
    await user.click(await screen.findByRole('button', { name: 'Как настроить мок CRM' }));
    const setup = await screen.findByTestId('mock-crm-setup');
    expect(await within(setup).findByDisplayValue('whsec_full_secret')).toBeInTheDocument();
    expect(within(setup).getByDisplayValue(EP)).toBeInTheDocument();
  });

  it('inbound log shows Russian event types and the stored reason of 404/409 results', async () => {
    const base = {
      endpoint_id: EP,
      booking_id: null,
      payload: {},
      received_at: '2029-01-01T00:00:00Z',
      duplicate_count: 0,
      last_duplicate_at: null,
    };
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.endpoints(BID)}`]: () => ok({ items: [endpoint] }),
      [`GET ${apiPaths.inboundEvents(BID)}`]: () =>
        ok({
          items: [
            {
              ...base,
              id: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
              event_id: 'evt-1',
              type: 'booking.status_changed',
              result_status: 409,
              result_body: {
                error: { code: 'INVALID_TRANSITION', message: 'Нельзя подтвердить отменённое бронирование' },
              },
            },
            {
              ...base,
              id: 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2',
              event_id: 'evt-2',
              type: 'booking.cancelled',
              result_status: 404,
              result_body: { error: { code: 'NOT_FOUND', message: 'Бронирование не найдено' } },
            },
            {
              ...base,
              id: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3',
              event_id: 'evt-3',
              type: 'booking.cancelled',
              result_status: 200,
              result_body: { ok: true },
              duplicate_count: 2,
              last_duplicate_at: '2029-01-01T00:01:00Z',
            },
          ],
        }),
    });
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations?tab=inbound`);
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Смена статуса')).toBeInTheDocument();
    expect(within(table).getAllByText('Отмена')).toHaveLength(2);
    expect(within(table).queryByText('booking.status_changed')).not.toBeInTheDocument();
    expect(within(table).getByText('Нельзя подтвердить отменённое бронирование')).toBeInTheDocument();
    expect(within(table).getByText('Бронирование не найдено')).toBeInTheDocument();
    expect(within(table).getAllByTestId('inbound-reason')).toHaveLength(2);
    // a repeated event id is marked as a duplicate (only that row)
    expect(within(table).getAllByTestId('inbound-duplicate')).toHaveLength(1);
    expect(within(table).getByTestId('inbound-duplicate')).toHaveTextContent('дубль ×2');
  });

  it('deliveries log shows failures and retries dead deliveries', async () => {
    const delivery = {
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      endpoint_id: EP,
      endpoint_name: 'amoCRM',
      event_id: '99999999-9999-4999-8999-999999999999',
      event_type: 'booking.created',
      booking_id: 'dddddddd-dddd-4ddd-8ddd-000000000001',
      status: 'dead',
      attempts: 8,
      total_attempts: 8,
      manual_retries: 0,
      next_attempt_at: null,
      last_attempt_at: '2029-01-01T00:00:00Z',
      last_status_code: 500,
      last_error: 'HTTP 500',
      delivered_at: null,
      created_at: '2029-01-01T00:00:00Z',
    };
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.endpoints(BID)}`]: () => ok({ items: [endpoint] }),
      [`GET ${apiPaths.deliveries(BID)}`]: () => ok({ items: [delivery] }),
      [`POST ${apiPaths.deliveryRetry(BID, delivery.id)}`]: () => ok({ ...delivery, status: 'pending' }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations?tab=deliveries`);
    expect((await screen.findAllByText(/HTTP 500/)).length).toBeGreaterThan(0);
    expect(screen.getByRole('table')).toHaveTextContent('Не доставлено');
    await user.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() =>
      expect(api.callsTo('POST', apiPaths.deliveryRetry(BID, delivery.id))).toHaveLength(1),
    );
  });

  it('deliveries log: 401 shown once with a secret hint; after «Повторить» the earlier attempts stay counted', async () => {
    const failed = {
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      endpoint_id: EP,
      endpoint_name: 'amoCRM',
      event_id: '99999999-9999-4999-8999-999999999999',
      event_type: 'booking.created',
      booking_id: 'dddddddd-dddd-4ddd-8ddd-000000000001',
      status: 'failed',
      attempts: 1,
      total_attempts: 1,
      manual_retries: 0,
      next_attempt_at: '2029-01-01T00:01:00Z',
      last_attempt_at: '2029-01-01T00:00:00Z',
      last_status_code: 401,
      last_error: 'HTTP 401',
      delivered_at: null,
      created_at: '2029-01-01T00:00:00Z',
    };
    const requeued = { ...failed, status: 'pending', attempts: 0, manual_retries: 1 };
    let current: object = failed;
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.endpoints(BID)}`]: () => ok({ items: [endpoint] }),
      [`GET ${apiPaths.deliveries(BID)}`]: () => ok({ items: [current] }),
      [`POST ${apiPaths.deliveryRetry(BID, failed.id)}`]: () => {
        current = requeued;
        return ok(requeued);
      },
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations?tab=deliveries`);
    const response = await screen.findByTestId('delivery-response');
    expect(within(response).getAllByText(/HTTP 401/)).toHaveLength(1);
    expect(within(response).getByTestId('delivery-hint')).toHaveTextContent(/Подпись отклонена.*секрет/);
    expect(screen.getByTestId('delivery-attempts')).toHaveTextContent('1');

    await user.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() =>
      expect(screen.getByTestId('delivery-attempts')).toHaveTextContent('1 попытка, затем ручной повтор'),
    );
    expect(screen.getByTestId('delivery-response')).toHaveTextContent('до повтора: HTTP 401');
  });

  it('on phones the deliveries log is a list of cards with status, error and «Повторить» visible', async () => {
    const delivery = {
      id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      endpoint_id: EP,
      endpoint_name: 'amoCRM',
      event_id: '99999999-9999-4999-8999-999999999999',
      event_type: 'booking.created',
      booking_id: 'dddddddd-dddd-4ddd-8ddd-000000000001',
      status: 'dead',
      attempts: 8,
      total_attempts: 8,
      manual_retries: 0,
      next_attempt_at: null,
      last_attempt_at: '2029-01-01T00:00:00Z',
      last_status_code: 500,
      last_error: 'connect ECONNREFUSED',
      delivered_at: null,
      created_at: '2029-01-01T00:00:00Z',
    };
    phoneWidth();
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.endpoints(BID)}`]: () => ok({ items: [endpoint] }),
      [`GET ${apiPaths.deliveries(BID)}`]: () => ok({ items: [delivery] }),
      [`POST ${apiPaths.deliveryRetry(BID, delivery.id)}`]: () => ok({ ...delivery, status: 'pending' }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations?tab=deliveries`);
    const card = await screen.findByTestId('delivery-card');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(card).toHaveTextContent('Не доставлено');
    expect(card).toHaveTextContent('попыток: 8');
    expect(card).toHaveTextContent('connect ECONNREFUSED');
    await user.click(within(card).getByRole('button', { name: 'Повторить' }));
    await waitFor(() =>
      expect(api.callsTo('POST', apiPaths.deliveryRetry(BID, delivery.id))).toHaveLength(1),
    );
  });

  it('API key is shown once after creation with a usage example', async () => {
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.apiKeys(BID)}`]: () => ok({ items: [] }),
      [`POST ${apiPaths.apiKeys(BID)}`]: () => ({
        status: 201,
        body: {
          api_key: {
            id: 'k',
            name: 'CRM',
            key_prefix: 'hbk_abcd',
            created_at: '2029-01-01T00:00:00Z',
            last_used_at: null,
            revoked_at: null,
          },
          key: 'hbk_abcd_secret',
        },
      }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations?tab=api-keys`);
    await user.click(await screen.findByRole('button', { name: 'Создать ключ' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Создать' }));
    expect(await screen.findByDisplayValue('hbk_abcd_secret')).toBeInTheDocument();
    expect(screen.getByText(/больше не сможем его показать/)).toBeInTheDocument();
    expect(screen.getByText(/Idempotency-Key/, { selector: 'pre' })).toBeInTheDocument();
  });
});

describe('IntegrationsPage API keys table', () => {
  it('scrolls inside its own container instead of widening the page', async () => {
    mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.apiKeys(BID)}`]: () =>
        ok({
          items: [
            {
              id: 'k',
              name: 'CRM',
              key_prefix: 'hbk_abcd',
              created_at: '2029-01-01T00:00:00Z',
              last_used_at: null,
              revoked_at: null,
            },
          ],
        }),
    });
    renderAt('/admin/:bid/integrations', <IntegrationsPage />, `/admin/${BID}/integrations?tab=api-keys`);
    const table = await screen.findByRole('table');
    expect(screen.getByTestId('api-keys-scroll')).toContainElement(table);
    expect(within(table).getByText('Активен')).toBeInTheDocument();
  });
});

describe('SettingsPage', () => {
  it('checks slug availability and saves settings', async () => {
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.locations(BID)}`]: () =>
        ok({ items: [{ id: LOC, name: 'Основная', address: null, halls_count: 2 }] }),
      [`GET ${apiPaths.slugCheck}`]: (req) =>
        ok({ slug: req.query.get('slug'), valid: true, available: req.query.get('slug') !== 'taken' }),
      [`PATCH ${apiPaths.business(BID)}`]: (req) => ok(business(req.body as object)),
      [`GET ${apiPaths.me}`]: () => ok({ user: { id: BID, phone: '+7', name: null }, memberships: [] }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/settings', <SettingsPage />, `/admin/${BID}/settings`);
    const slug = await screen.findByLabelText(/Адрес публичной ссылки/);
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    await user.clear(slug);
    await user.type(slug, 'taken');
    expect(await screen.findByText('Этот адрес уже занят')).toBeInTheDocument();
    await user.clear(slug);
    await user.type(slug, 'new-slug');
    expect(await screen.findByLabelText('Адрес свободен')).toBeInTheDocument();
    const policy = screen.getByLabelText(/Отмена клиентом/);
    await user.clear(policy);
    await user.type(policy, '24');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.callsTo('PATCH', apiPaths.business(BID))).toHaveLength(1));
    expect(api.callsTo('PATCH', apiPaths.business(BID))[0]!.body).toEqual({
      name: 'Студия',
      slug: 'new-slug',
      timezone: 'Europe/Moscow',
      cancel_policy_hours: 24,
    });
    // the last location with halls cannot be deleted
    expect(screen.getByRole('button', { name: 'Удалить локацию' })).toBeDisabled();
  });

  it('«Новая локация»: no error on open; «Укажите название» after an empty submit, gone once typed', async () => {
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.locations(BID)}`]: () =>
        ok({ items: [{ id: LOC, name: 'Основная', address: null, halls_count: 2 }] }),
      [`POST ${apiPaths.locations(BID)}`]: (req) => ({
        status: 201,
        body: { id: 'aaaaaaaa-0000-4000-8000-00000000000b', halls_count: 0, ...(req.body as object) },
      }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/settings', <SettingsPage />, `/admin/${BID}/settings`);
    await user.click(await screen.findByRole('button', { name: 'Добавить' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText('Укажите название')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('Укажите название')).toBeInTheDocument();
    expect(api.callsTo('POST', apiPaths.locations(BID))).toHaveLength(0);
    await user.type(within(dialog).getByLabelText(/Название/), 'Вторая');
    expect(within(dialog).queryByText('Укажите название')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.callsTo('POST', apiPaths.locations(BID))).toHaveLength(1));
  });
});

describe('AnalyticsPage', () => {
  const m = (over: Partial<AnalyticsMetrics> = {}): AnalyticsMetrics => ({
    revenue: 0,
    paid_revenue: 0,
    bookings_count: 0,
    cancelled_count: 0,
    booked_minutes: 0,
    open_minutes: 840,
    utilization: 0,
    ...over,
  });

  it('shows KPIs, per-hall utilization and requests the selected period', async () => {
    const api = mockApi({
      [`GET ${apiPaths.business(BID)}`]: () => ok(business()),
      [`GET ${apiPaths.analytics(BID)}`]: (req) =>
        ok({
          from: req.query.get('from'),
          to: req.query.get('to'),
          timezone: 'Europe/Moscow',
          totals: m({
            revenue: 1_000_000,
            paid_revenue: 400_000,
            bookings_count: 4,
            booked_minutes: 420,
            utilization: 0.5,
          }),
          by_hall: [
            {
              ...m({ revenue: 1_000_000, utilization: 0.5, booked_minutes: 420 }),
              hall_id: HALL_A,
              hall_name: 'Большой зал',
            },
          ],
          by_day: [
            { ...m({ revenue: 600_000 }), date: '2030-01-01' },
            { ...m({ revenue: 400_000 }), date: '2030-01-02' },
          ],
        }),
    });
    const user = userEvent.setup();
    renderAt('/admin/:bid/analytics', <AnalyticsPage />, `/admin/${BID}/analytics`);
    expect(await screen.findByTestId('kpi-Выручка')).toHaveTextContent(/10\s000/);
    expect(screen.getByTestId('kpi-Загрузка залов')).toHaveTextContent('50%');
    expect(screen.getByTestId('kpi-Средний чек')).toHaveTextContent(/2\s500/);
    expect(screen.getByLabelText('Загрузка Большой зал')).toBeInTheDocument();
    expect(screen.getAllByTestId('day-bar').length).toBeGreaterThanOrEqual(2);

    // Day charts are readable without hover: a scale, value labels, and a tap shows the day's numbers.
    const [revenueAxis, utilAxis] = screen.getAllByTestId('day-bars-axis');
    expect(revenueAxis).toHaveTextContent(/6\s000/);
    expect(utilAxis).toHaveTextContent('100%');
    expect(utilAxis).toHaveTextContent('0%');
    const values = screen.getAllByTestId('day-bar-value').map((v) => v.textContent?.replace(/\s/g, ' '));
    expect(values).toEqual(
      expect.arrayContaining([expect.stringMatching(/6 000/), expect.stringMatching(/4 000/)]),
    );
    const revenueBars = screen.getAllByTestId('day-bar').slice(0, 2);
    expect(revenueBars[1]).toHaveAttribute('tabindex', '0');
    expect(revenueBars[1]).toHaveAccessibleName(/4\s000.*бронирований: 0/);
    await user.click(revenueBars[1]!);
    expect(screen.getAllByTestId('day-bar-details')[0]).toHaveTextContent(
      /2 января: 4\s000.*бронирований: 0/,
    );
    expect(await screen.findByRole('tooltip')).toBeInTheDocument();

    const first = api.callsTo('GET', apiPaths.analytics(BID))[0]!;
    await user.click(screen.getByRole('button', { name: '7 дней' }));
    await waitFor(() => expect(api.callsTo('GET', apiPaths.analytics(BID)).length).toBe(2));
    expect(api.callsTo('GET', apiPaths.analytics(BID))[1]!.query.get('from')).not.toBe(
      first.query.get('from'),
    );
  });
});

describe('AdminLayout', () => {
  it('shows a friendly message for a business the user has no access to', async () => {
    mockApi({ [`GET ${apiPaths.business(BID)}`]: () => apiError(404, 'NOT_FOUND', 'Не найдено') });
    renderAt('/admin/:bid/*', <AdminLayout />, `/admin/${BID}/calendar`);
    expect(await screen.findByText('Бизнес не найден или у вас нет к нему доступа')).toBeInTheDocument();
  });

  it('shows navigation and the public link', async () => {
    mockApi({ [`GET ${apiPaths.business(BID)}`]: () => ok(business()) });
    renderAt('/admin/:bid/*', <AdminLayout />, `/admin/${BID}/calendar`);
    expect(await screen.findByText('/b/studio')).toBeInTheDocument();
    for (const label of ['Календарь', 'Залы', 'Тарифы', 'Интеграции', 'Аналитика', 'Настройки'])
      expect(screen.getByRole('link', { name: label })).toBeInTheDocument();
  });
});
