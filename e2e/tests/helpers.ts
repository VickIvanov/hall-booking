import { type APIRequestContext, expect, type Page } from '@playwright/test';

export const MOCK_CRM_URL = process.env.MOCK_CRM_URL ?? 'http://localhost:4000';
export const DEMO_SLUG = 'ipanema-demo';
export const TOKEN_STORAGE_KEY = 'hb.session';

export const randomPhone = () => `+7999${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;

/** A random future date (YYYY-MM-DD) so repeated runs against the same database don't collide. */
export const randomFutureDate = (minDays = 5, spanDays = 150) =>
  new Date(Date.now() + (minDays + Math.floor(Math.random() * spanDays)) * 86_400_000)
    .toISOString()
    .slice(0, 10);

/** Phone + code 0000 through the UI (PhoneLoginForm). */
export async function loginWithCode(page: Page, phone: string) {
  await page.getByLabel('Номер телефона').fill(phone);
  await page.getByRole('button', { name: 'Получить код' }).click();
  await expect(page.getByText('Демо-режим: введите 0000')).toBeVisible();
  // Mantine PinInput: typing into the first cell moves focus along and auto-submits on completion.
  await page.getByLabel('Код из СМС').first().click();
  await page.keyboard.type('0000');
}

/** Session token through the API (no UI). */
export async function apiLogin(request: APIRequestContext, phone = randomPhone()): Promise<string> {
  await request.post('/api/v1/auth/otp/request', { data: { phone } });
  const res = await request.post('/api/v1/auth/otp/verify', { data: { phone, code: '0000' } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).token as string;
}
