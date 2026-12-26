/** Client booking on a phone-sized screen: slot grid → bottom bar → drawer → login → confirm. */
import { expect, test } from '@playwright/test';
import { DEMO_SLUG, loginWithCode, randomFutureDate, randomPhone } from './helpers';

test('mobile: guest books a slot through the bottom drawer', async ({ page, request }) => {
  const business = await (await request.get(`/api/v1/public/${DEMO_SLUG}`)).json();
  const hall = business.halls.find((h: { name: string }) => h.name === 'Большой зал');
  const hour = String(9 + Math.floor(Math.random() * 12)).padStart(2, '0');

  await page.goto(`/b/${DEMO_SLUG}?hall=${hall.id}&date=${randomFutureDate()}`);
  await page.getByTestId(`slot-${hour}:00`).click();
  const bar = page.getByTestId('selection-bar');
  await expect(bar).toBeVisible();
  await bar.getByRole('button').last().click();

  await loginWithCode(page, randomPhone());
  await page.getByLabel('Ваше имя').fill('Мобильный клиент');
  await page.getByRole('button', { name: /^Забронировать/ }).click();
  await expect(page.getByTestId('booking-success')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
