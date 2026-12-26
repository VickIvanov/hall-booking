/**
 * Two-way integration (ТЗ 3.5) against the running stack with a PRIVATE mock CRM:
 * the spec starts its own instance of the mock-crm app (same code as the docker service) on a random port, so it
 * never reconfigures the shared demo mock on :4000 and can run alongside other specs. The webhook worker reaches
 * it at E2E_MOCK_HOST (default: host.docker.internal for the docker stack, localhost for dev servers).
 *
 *  1. admin connects the CRM in the UI → create / update / cancel webhooks arrive signed (verified by the mock),
 *     in order, once each; the deliveries log shows them;
 *  2. mock CRM buttons (confirm, paid, cancel ×2) change the booking → visible in the admin calendar; the duplicate
 *     cancel has no second effect; changes echo back with source=external;
 *  3. the CRM fails N times → the worker retries with backoff and finally delivers (once);
 *  4. a delivery that exhausted its attempts (dead) is retried manually from the deliveries log → delivered.
 */
import type { AddressInfo } from 'node:net';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { buildMockCrm, type MockCrm, WEBHOOK_PATH } from '../../mock-crm/src/app';
import { signRequest } from '../../packages/shared/src/webhook-signature';
import { randomFutureDate, TOKEN_STORAGE_KEY } from './helpers';
import {
  type BookingDto,
  type BusinessDto,
  everyDay,
  type HallDto,
  mskIso,
  Owner,
  uniqueTag,
} from './fixtures';

const API_BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173';
const MOCK_HOST =
  process.env.E2E_MOCK_HOST ?? (process.env.E2E_BASE_URL ? 'host.docker.internal' : 'localhost');

interface Delivery {
  id: string;
  event_type: string;
  status: 'pending' | 'failed' | 'delivered' | 'dead';
  attempts: number;
  last_status_code: number | null;
  next_attempt_at: string | null;
}

test.describe.configure({ mode: 'serial' });

let mock: MockCrm;
let api: APIRequestContext;
let mockUrl: string;
let owner: Owner;
let business: BusinessDto;
let hall: HallDto;
let endpointId: string;
let endpointSecret: string;
const date = randomFutureDate(10, 100);
const tag = uniqueTag();

test.beforeAll(async ({ playwright }) => {
  mock = await buildMockCrm({ targetApiUrl: API_BASE });
  await mock.listen({ port: 0, host: '0.0.0.0' });
  mockUrl = `http://localhost:${(mock.server.address() as AddressInfo).port}`;

  // Worker-scoped API context: the per-test `request` fixture is disposed between tests of this serial file.
  api = await playwright.request.newContext({ baseURL: API_BASE });
  owner = await Owner.create(api);
  business = await owner.createBusiness(`Интеграции E2E ${tag}`);
  hall = await owner.createHall(business.id, {
    name: 'Зал Интеграций',
    base_price_per_hour: 100_000,
    working_hours: everyDay('09:00', '22:00'),
  });
});

test.afterAll(async () => {
  await api?.dispose();
  await mock?.close();
});

const webhookUrl = () => `${mockUrl.replace('localhost', MOCK_HOST)}${WEBHOOK_PATH}`;

async function asAdmin(page: Page) {
  await page.addInitScript(({ key, value }) => localStorage.setItem(key, value), {
    key: TOKEN_STORAGE_KEY,
    value: owner.token,
  });
}

function createBooking(from: string, to: string, extra: Record<string, unknown> = {}) {
  return owner.post<BookingDto>(`/businesses/${business.id}/bookings`, {
    hall_id: hall.id,
    starts_at: mskIso(date, from),
    ends_at: mskIso(date, to),
    client_name: `Клиент ${from}`,
    client_phone: '+79990001122',
    ...extra,
  });
}

const deliveriesOf = async (bookingId: string) =>
  (
    await owner.get<{ items: Delivery[] }>(
      `/businesses/${business.id}/integrations/deliveries?booking_id=${bookingId}`,
    )
  ).items;

const mockEventsOf = (bookingId: string) =>
  mock.state
    .listEvents()
    .filter((e) => e.booking_id === bookingId)
    .sort((a, b) => a.payload.data.booking.version - b.payload.data.booking.version);

test('admin connects the CRM → created / updated / cancelled webhooks arrive signed, in order, once', async ({
  page,
}) => {
  test.setTimeout(60_000);

  // ── Admin UI: connect the external system.
  await asAdmin(page);
  await page.goto(`/admin/${business.id}/integrations`);
  await expect(page.getByText('Нет подключённых систем')).toBeVisible();
  await page.getByRole('button', { name: 'Подключить систему' }).click();
  const form = page.getByRole('dialog', { name: 'Подключить внешнюю систему' });
  await form.getByLabel('Название').fill('Мок CRM e2e');
  await form.getByLabel('URL для вебхуков').fill(webhookUrl());
  await form.getByRole('button', { name: 'Сохранить' }).click();
  await expect(form).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Мок CRM e2e' })).toBeVisible();

  const secretField = page.getByLabel('Секрет подписи (HMAC-SHA256)');
  await expect(secretField).toHaveValue(/…$/); // masked until revealed
  await page.getByRole('button', { name: 'Показать секрет' }).click();
  await expect(secretField).toHaveValue(/^whsec_[^…]+$/);
  const secret = await secretField.inputValue();
  endpointSecret = secret;
  const inboundUrl = await page
    .getByLabel('Входящие события (смена статуса, отмена) принимаем по адресу')
    .inputValue();
  endpointId = /\/integrations\/inbound\/([0-9a-f-]{36})$/.exec(inboundUrl)?.[1] ?? '';
  expect(endpointId).not.toBe('');

  // ── Mock CRM UI: paste the secret and endpoint id.
  const crm = await page.context().newPage();
  await crm.goto(mockUrl);
  await crm.locator('#secret').fill(secret);
  await crm.locator('#endpoint').fill(endpointId);
  await crm.getByRole('button', { name: 'Сохранить' }).click();
  await expect(crm.locator('#config')).toContainText(secret.slice(0, 10));
  await expect(crm.locator('#config')).toContainText(endpointId);

  // ── create → move (update) → cancel through the admin API.
  const created = await createBooking('10:00', '11:00');
  const moved = await owner.patch<BookingDto>(`/businesses/${business.id}/bookings/${created.id}`, {
    version: created.version,
    starts_at: mskIso(date, '12:00'),
    ends_at: mskIso(date, '13:00'),
  });
  const cancelled = await owner.post<BookingDto>(`/businesses/${business.id}/bookings/${created.id}/cancel`, {
    version: moved.version,
    reason: 'e2e',
  });
  expect(cancelled.status).toBe('cancelled');

  await expect
    .poll(() => mockEventsOf(created.id).map((e) => e.type), { timeout: 20_000 })
    .toEqual(['booking.created', 'booking.updated', 'booking.cancelled']);
  const events = mockEventsOf(created.id);
  for (const e of events) {
    expect(e.source).toBe('admin');
    expect(e.deliveries).toBe(1);
    expect(e.payload.business_id).toBe(business.id);
  }
  // Delivered in order: the CRM received them in event order.
  const receivedOrder = [...events].sort((a, b) => a.received_at.localeCompare(b.received_at));
  expect(receivedOrder.map((e) => e.type)).toEqual(events.map((e) => e.type));
  const update = events[1]!.payload.data;
  expect(update.booking.starts_at).toBe(mskIso(date, '12:00'));
  expect(update.previous?.starts_at).toBe(mskIso(date, '10:00'));
  expect(events[2]!.payload.data.booking.status).toBe('cancelled');
  // Every accepted request had a valid signature; nothing was rejected.
  expect(mock.state.stats.rejected_signature).toBe(0);
  expect(mock.state.stats.rejected_payload).toBe(0);
  expect(mock.state.bookings.get(created.id)?.status).toBe('cancelled');

  // ── Admin deliveries log.
  await page.bringToFront();
  await page.getByRole('tab', { name: 'Журнал доставок' }).click();
  const rows = page.getByRole('row').filter({ hasText: created.id.slice(0, 8) });
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: 'Доставлено' })).toHaveCount(3);
  for (const label of ['Создание', 'Изменение', 'Отмена']) {
    await expect(rows.filter({ hasText: label })).toHaveCount(1);
  }
  await crm.close();
});

test('mock CRM buttons confirm, mark paid and cancel (twice) → reflected in the admin calendar', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const booking = await createBooking('15:00', '17:00', { status: 'pending', client_name: 'Клиент из CRM' });
  await expect
    .poll(() => mock.state.bookings.get(booking.id)?.status ?? null, { timeout: 20_000 })
    .toBe('pending');

  // ── Mock CRM UI.
  const crm = await page.context().newPage();
  await crm.goto(mockUrl);
  const row = crm.locator('#bookings tr').filter({ hasText: booking.id.slice(0, 8) });
  await expect(row).toContainText('pending');

  await row.getByRole('button', { name: 'Подтвердить' }).click();
  await expect(crm.locator('#toast')).toContainText('HTTP 200');
  // The change echoes back as booking.updated (source=external) and the CRM view updates.
  await expect(row).toContainText('confirmed', { timeout: 20_000 });

  await row.getByRole('button', { name: 'Оплачено' }).click();
  await expect(crm.locator('#toast')).toContainText('HTTP 200');
  await expect(row.locator('td').nth(4)).toHaveText('paid', { timeout: 20_000 });

  // ── Admin calendar shows the new status and payment.
  await asAdmin(page);
  await page.goto(`/admin/${business.id}/calendar?date=${date}`);
  const block = page.getByRole('button', { name: 'Клиент из CRM, 15:00–17:00' });
  await block.click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toContainText('Подтверждено');
  await expect(drawer).toContainText('Оплачено');
  await page.keyboard.press('Escape');

  // ── Cancel ×2: the very same signed event twice → one effect, same stored answer.
  await row.getByRole('button', { name: 'Отменить ×2' }).click();
  await expect(crm.locator('#toast')).toContainText('#1 → HTTP 200');
  await expect(crm.locator('#toast')).toContainText('#2 → HTTP 200');
  const [second, first] = mock.state.inbound.filter((i) => i.booking_id === booking.id).slice(0, 2);
  expect(first!.event_id).toBe(second!.event_id);
  expect(second!.response).toEqual(first!.response);
  await expect(row).toContainText('cancelled', { timeout: 20_000 });

  await page.reload();
  await expect(page.getByRole('button', { name: 'Клиент из CRM, 15:00–17:00' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Забронировать Зал Интеграций в 15:00' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Забронировать Зал Интеграций в 16:30' })).toBeVisible();

  const after = await owner.get<BookingDto>(`/businesses/${business.id}/bookings/${booking.id}`);
  expect(after.status).toBe('cancelled');
  expect(after.payment_status).toBe('paid');
  expect(after.cancelled_by).toBe('external');

  // Outbound echoes: created (admin) + 3 external changes, the duplicate cancel produced no second event.
  await expect
    .poll(async () => (await deliveriesOf(booking.id)).filter((d) => d.status === 'delivered').length, {
      timeout: 20_000,
    })
    .toBe(4);
  const deliveries = await deliveriesOf(booking.id);
  expect(deliveries.map((d) => d.event_type).sort()).toEqual([
    'booking.cancelled',
    'booking.created',
    'booking.updated',
    'booking.updated',
  ]);
  const echoes = mockEventsOf(booking.id).filter((e) => e.source === 'external');
  expect(echoes.map((e) => e.type)).toEqual(['booking.updated', 'booking.updated', 'booking.cancelled']);

  // Admin's inbound log has the event stored once.
  await page.goto(`/admin/${business.id}/integrations?tab=inbound`);
  await expect(page.getByText(first!.event_id)).toHaveCount(1);
  await crm.close();

  // ── Error handling of inbound events.
  const sendInbound = async (payload: Record<string, unknown>) =>
    (await mock.inject({ method: 'POST', url: '/api/send-inbound', payload })).json() as Promise<{
      responses: { status: number; body: { error?: { code: string } } }[];
    }>;
  // Invalid transition (cancelled → confirmed) → 409, stored: the repeat gets the very same answer.
  const invalid = await sendInbound({
    type: 'booking.status_changed',
    booking_id: booking.id,
    status: 'confirmed',
    repeat: 2,
  });
  expect(invalid.responses.map((r) => r.status)).toEqual([409, 409]);
  expect(invalid.responses[0]!.body.error?.code).toBe('INVALID_TRANSITION');
  expect(invalid.responses[1]!.body).toEqual(invalid.responses[0]!.body);
  // Unknown booking → 404.
  const unknown = await sendInbound({ type: 'booking.cancelled', external_ref: `nope-${tag}` });
  expect(unknown.responses.map((r) => r.status)).toEqual([404]);
  // Bad signature / stale timestamp → 401 and no effect.
  const inboundPath = `/api/v1/integrations/inbound/${endpointId}`;
  const event = (id: string) =>
    JSON.stringify({
      event_id: id,
      type: 'booking.status_changed',
      booking_id: booking.id,
      payment_status: 'refunded',
      occurred_at: new Date().toISOString(),
    });
  const forged = event(`forged-${tag}`);
  const badSig = await api.post(inboundPath, {
    headers: {
      ...signRequest({ secret: 'whsec_wrong_secret_123', id: `forged-${tag}`, event: 'x', rawBody: forged }),
    },
    data: forged,
  });
  expect(badSig.status()).toBe(401);
  const staleBody = event(`stale-${tag}`);
  const stale = await api.post(inboundPath, {
    headers: {
      ...signRequest({
        secret: endpointSecret,
        id: `stale-${tag}`,
        event: 'x',
        rawBody: staleBody,
        nowSec: Math.floor(Date.now() / 1000) - 600,
      }),
    },
    data: staleBody,
  });
  expect(stale.status()).toBe(401);
  const unchanged = await owner.get<BookingDto>(`/businesses/${business.id}/bookings/${booking.id}`);
  expect(unchanged.payment_status).toBe('paid');
  expect(unchanged.version).toBe(after.version);
});

test('CRM fails twice → the worker retries with backoff and delivers once', async ({ page }) => {
  test.setTimeout(120_000);
  // Failure injection through the mock UI.
  const crm = await page.context().newPage();
  await crm.goto(mockUrl);
  await crm.locator('#failNext').fill('2');
  await crm.locator('#failStatus').fill('503');
  await crm.getByRole('button', { name: 'Включить сбои' }).click();
  await expect(crm.locator('#config')).toContainText('сбоев впереди: 2 (HTTP 503)');
  await crm.close();
  const failuresBefore = mock.state.stats.injected_failures;

  const booking = await createBooking('18:00', '19:00');

  // First attempt fails and is scheduled for a later retry.
  await expect
    .poll(async () => (await deliveriesOf(booking.id))[0]?.status ?? null, { timeout: 20_000 })
    .toBe('failed');
  const failed = (await deliveriesOf(booking.id))[0]!;
  expect(failed.last_status_code).toBe(503);
  expect(Date.parse(failed.next_attempt_at!)).toBeGreaterThan(Date.now());

  // Backoff 10 s·2^(n-1) ±20% → delivered on the 3rd attempt within ~40 s.
  await expect
    .poll(async () => (await deliveriesOf(booking.id))[0]?.status ?? null, {
      timeout: 75_000,
      intervals: [2_000],
    })
    .toBe('delivered');
  const delivered = (await deliveriesOf(booking.id))[0]!;
  expect(delivered.attempts).toBe(3);
  expect(delivered.last_status_code).toBe(200);
  expect(mock.state.stats.injected_failures - failuresBefore).toBe(2);
  const received = mockEventsOf(booking.id);
  expect(received).toHaveLength(1);
  expect(received[0]!.deliveries).toBe(1);
});

test('dead delivery (attempts exhausted) is retried manually from the deliveries log', async ({ page }) => {
  // The worker exhausts the attempts on its own (a manual retry resets the attempt budget, so it cannot be used to
  // reach `dead`). The isolated e2e stack (scripts/e2e-stack.sh) runs with WEBHOOK_MAX_ATTEMPTS=3 and a 4 s backoff
  // base, so this takes ~15 s; against a stack with production defaults it is skipped.
  test.skip(process.env.E2E_FAST_RETRIES !== '1', 'needs the e2e stack (scripts/e2e-stack.sh)');
  test.setTimeout(120_000);
  await mock.inject({ method: 'POST', url: '/api/config', payload: { fail_next: 1000, fail_status: 500 } });
  const failuresBefore = mock.state.stats.injected_failures;
  const booking = await createBooking('20:00', '21:00');

  await expect
    .poll(async () => (await deliveriesOf(booking.id))[0]?.status ?? null, {
      timeout: 60_000,
      intervals: [1_000],
    })
    .toBe('dead');
  const last = (await deliveriesOf(booking.id))[0]!;
  expect(last.attempts).toBe(3);
  expect(last.last_status_code).toBe(500);
  expect(last.next_attempt_at).toBeNull();
  // Dead means no more automatic attempts: nothing is scheduled (next_attempt_at null above) and the CRM received
  // exactly the counted attempts — no condition-free sleep needed.
  expect(mock.state.stats.injected_failures - failuresBefore).toBe(last.attempts);
  expect(mockEventsOf(booking.id)).toHaveLength(0);

  // CRM is healthy again; the admin retries the dead letter from the UI.
  await mock.inject({ method: 'POST', url: '/api/config', payload: { fail_next: 0 } });
  await asAdmin(page);
  await page.goto(`/admin/${business.id}/integrations?tab=deliveries`);
  const row = page.getByRole('row').filter({ hasText: booking.id.slice(0, 8) });
  await expect(row).toContainText('Не доставлено');
  await expect(row).toContainText('HTTP 500');
  await row.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByText('Доставка поставлена в очередь')).toBeVisible();
  await expect(row).toContainText('Доставлено', { timeout: 20_000 });
  await expect(row.getByRole('button', { name: 'Повторить' })).toHaveCount(0);

  const delivered = (await deliveriesOf(booking.id))[0]!;
  expect(delivered.status).toBe('delivered');
  // a manual retry starts a fresh attempt budget: one attempt, delivered
  expect(delivered.attempts).toBe(1);
  const received = mockEventsOf(booking.id);
  expect(received.map((e) => e.type)).toEqual(['booking.created']);
  expect(received[0]!.deliveries).toBe(1);
});
