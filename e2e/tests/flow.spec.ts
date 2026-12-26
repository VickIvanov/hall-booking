/**
 * End-to-end demo flow against the docker compose stack (E2E_BASE_URL=http://localhost:8080) with the seeded demo
 * business and the mock CRM (MOCK_CRM_URL, default http://localhost:4000):
 *  1. a new admin logs in with code 0000, goes through onboarding and lands on the calendar;
 *  2. a guest books a slot on the public page (inline phone login), and the booking.created webhook reaches the CRM;
 *  3. the CRM cancels it via the signed inbound API, and the client sees it cancelled in /me.
 */
import { expect, test } from '@playwright/test';
import { DEMO_SLUG, MOCK_CRM_URL, loginWithCode, randomFutureDate, randomPhone } from './helpers';

test('admin: login with code 0000 → onboarding → calendar', async ({ page }) => {
  await page.goto('/admin/login');
  await loginWithCode(page, randomPhone());

  await expect(page).toHaveURL(/\/admin\/onboarding/);
  await page.getByLabel('Название студии или бизнеса').fill(`E2E студия ${Date.now()}`);
  await page.getByRole('button', { name: 'Далее' }).click();
  await page.getByLabel('Название зала 1').fill('Зал E2E');
  await page.getByLabel('Цена зала 1').fill('1500');
  await page.getByRole('button', { name: 'Далее' }).click();
  await page.getByRole('button', { name: 'Создать' }).click();

  await expect(page.getByText(/принимает бронирования/)).toBeVisible();
  await expect(page.getByLabel('Публичная ссылка для клиентов')).toHaveValue(/\/b\/e2e-studiya-/);
  await page.getByRole('button', { name: 'Перейти в календарь' }).click();

  await expect(page).toHaveURL(/\/admin\/[0-9a-f-]{36}\/calendar/);
  await expect(page.getByText('Зал E2E').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Сегодня' })).toBeVisible();
});

test('client books on the public page → webhook reaches mock CRM → CRM cancels → /me shows it', async ({
  page,
  request,
}) => {
  const business = await (await request.get(`/api/v1/public/${DEMO_SLUG}`)).json();
  const hall = business.halls.find((h: { name: string }) => h.name === 'Малый зал');
  expect(hall).toBeTruthy();

  // A random future day / hour to keep repeated runs from colliding (Малый зал is open 08–23 every day).
  const date = randomFutureDate();
  const hour = String(9 + Math.floor(Math.random() * 12)).padStart(2, '0');

  await page.goto(`/b/${DEMO_SLUG}?hall=${hall.id}&date=${date}`);
  await expect(page.getByRole('heading', { name: 'Студия Ипанема (демо)' })).toBeVisible();
  await page.getByTestId(`slot-${hour}:00`).click();
  await expect(page.getByTestId('duration')).toContainText('1 ч');
  await expect(page.getByTestId('total')).toContainText('₽');

  await loginWithCode(page, randomPhone());
  await page.getByLabel('Ваше имя').fill('Клиент E2E');
  const created = page.waitForResponse(
    (r) => r.url().endsWith(`/public/${DEMO_SLUG}/bookings`) && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: /^Забронировать/ }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const booking = await response.json();
  await expect(page.getByTestId('booking-success')).toBeVisible();

  // Outbound: the worker delivers booking.created to the mock CRM (signed, verified there).
  await expect
    .poll(
      async () => {
        const state = await (await request.get(`${MOCK_CRM_URL}/api/state`)).json();
        return state.bookings.find((b: { id: string }) => b.id === booking.id)?.status ?? null;
      },
      { timeout: 20_000 },
    )
    .toBe('confirmed');

  // Inbound: the CRM cancels it; a duplicate delivery of the same event must not have a second effect.
  const inbound = await request.post(`${MOCK_CRM_URL}/api/send-inbound`, {
    data: { type: 'booking.cancelled', booking_id: booking.id, reason: 'Отмена из CRM (e2e)', repeat: 2 },
  });
  expect(inbound.ok()).toBeTruthy();
  const { responses } = await inbound.json();
  expect(responses.map((r: { status: number }) => r.status)).toEqual([200, 200]);
  expect(responses[1].body).toEqual(responses[0].body);

  await page.goto('/me');
  const card = page.getByTestId('my-booking').filter({ hasText: 'Малый зал' }).first();
  await expect(card).toContainText('Отменено');

  // The cancellation echo (source=external) also reaches the CRM.
  await expect
    .poll(
      async () => {
        const state = await (await request.get(`${MOCK_CRM_URL}/api/state`)).json();
        return state.bookings.find((b: { id: string }) => b.id === booking.id)?.status ?? null;
      },
      { timeout: 20_000 },
    )
    .toBe('cancelled');
});
