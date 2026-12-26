import { expect, test } from '@playwright/test';

test('landing page renders and links to admin login', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Онлайн-бронирование залов' })).toBeVisible();
  await page.getByRole('link', { name: 'Кабинет администратора' }).click();
  await expect(page).toHaveURL(/\/admin\/login/);
  await expect(page.getByText('Вход для администратора')).toBeVisible();
});
