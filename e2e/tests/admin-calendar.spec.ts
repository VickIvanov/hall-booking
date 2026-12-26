/**
 * Admin calendar against the real API: a fresh business (created via API), create a booking by clicking a free cell
 * with a live server quote, see it on the grid, cancel it from the drawer → the time is free again.
 */
import { expect, test } from '@playwright/test';
import { TOKEN_STORAGE_KEY, apiLogin, randomFutureDate } from './helpers';

test('admin creates a booking from a free cell, cancels it, and the slot is freed', async ({
  page,
  request,
}) => {
  const token = await apiLogin(request);
  const auth = { Authorization: `Bearer ${token}` };
  const business = await (
    await request.post('/api/v1/businesses', { headers: auth, data: { name: `Календарь E2E ${Date.now()}` } })
  ).json();
  const hours = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: '09:00', closes_at: '22:00' }));
  const hall = await request.post(`/api/v1/businesses/${business.id}/halls`, {
    headers: auth,
    data: { name: 'Зал А', base_price_per_hour: 150_000, working_hours: hours },
  });
  expect(hall.status()).toBe(201);

  await page.addInitScript(({ key, value }) => localStorage.setItem(key, value), {
    key: TOKEN_STORAGE_KEY,
    value: token,
  });
  const date = randomFutureDate();
  await page.goto(`/admin/${business.id}/calendar?date=${date}`);

  await page.getByRole('button', { name: 'Забронировать Зал А в 14:00' }).click();
  await page.getByLabel('Телефон').fill('+79990001122');
  await page.getByLabel('Имя').fill('Клиент из календаря');
  // Live server quote: 1 h × 1500 ₽ (base price, no rules).
  await expect(page.getByRole('dialog')).toContainText('1 500');
  await page.getByRole('dialog').getByRole('button', { name: 'Забронировать' }).click();

  const block = page.getByRole('button', { name: /Клиент из календаря, 14:00–15:00/ });
  await expect(block).toBeVisible();
  await expect(page.getByRole('button', { name: 'Забронировать Зал А в 14:00' })).toHaveCount(0);

  await block.click();
  await page.getByRole('button', { name: 'Отменить бронирование' }).click();
  await page
    .getByRole('dialog', { name: 'Отменить бронирование?' })
    .getByRole('button', { name: 'Отменить бронирование' })
    .click();

  await expect(page.getByRole('button', { name: 'Забронировать Зал А в 14:00' })).toBeVisible();
});
