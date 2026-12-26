/**
 * Client pages on a 390 px phone: the public booking page (header, hall cards, day strip, slot grid → bottom bar →
 * drawer → login → confirm) and the cabinet /me. Nothing may scroll sideways or be clipped.
 */
import { expect, type Page, test } from '@playwright/test';
import { DEMO_SLUG, loginWithCode, randomFutureDate, randomPhone } from './helpers';

/** The page never scrolls horizontally, and no element sticks out past the right edge of the viewport. */
async function expectNoHorizontalOverflow(page: Page) {
  const { overflow, offenders } = await page.evaluate(() => {
    const vw = window.innerWidth;
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // inside a horizontally scrollable container (the slot grid / day strip) overflow is intended
      let p: HTMLElement | null = el.parentElement;
      let scrollable = false;
      while (p && p !== document.body) {
        const ox = getComputedStyle(p).overflowX;
        if (ox === 'auto' || ox === 'scroll' || ox === 'hidden') {
          scrollable = true;
          break;
        }
        p = p.parentElement;
      }
      if (!scrollable && r.right > vw + 1)
        out.push(`${el.tagName.toLowerCase()}.${el.className}`.slice(0, 80));
    }
    return { overflow: document.documentElement.scrollWidth - vw, offenders: out.slice(0, 5) };
  });
  expect(offenders, 'elements past the right edge').toEqual([]);
  expect(overflow).toBeLessThanOrEqual(0);
}

test('mobile 390: public page layout — header, hall cards with the day price, slot grid', async ({
  page,
}) => {
  expect(page.viewportSize()?.width).toBe(390);
  await page.goto(`/b/${DEMO_SLUG}?date=${randomFutureDate()}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const halls = page.getByRole('radiogroup', { name: 'Зал' });
  await expect(halls.getByRole('radio').first()).toBeVisible();
  // the price on a card says which day it is for
  await expect(halls.getByTestId('hall-price').first()).toContainText(/₽\/ч на /);
  await expect(page.getByTestId(/^slot-/).first()).toBeVisible();
  await expectNoHorizontalOverflow(page);
  // hall cards fit the width (one column on a phone)
  const box = await halls.getByRole('radio').first().boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
});

test('mobile 390: guest books a slot through the bottom drawer, then sees it in /me', async ({
  page,
  request,
}) => {
  const business = await (await request.get(`/api/v1/public/${DEMO_SLUG}`)).json();
  const hall = business.halls.find((h: { name: string }) => h.name === 'Большой зал');
  const hour = String(9 + Math.floor(Math.random() * 12)).padStart(2, '0');

  await page.goto(`/b/${DEMO_SLUG}?hall=${hall.id}&date=${randomFutureDate()}`);
  await page.getByTestId(`slot-${hour}:00`).click();
  const bar = page.getByTestId('selection-bar');
  await expect(bar).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await bar.getByRole('button').last().click();

  await loginWithCode(page, randomPhone());
  await page.getByLabel('Ваше имя').fill('Мобильный клиент');
  const book = page.getByRole('button', { name: /^Забронировать/ });
  await expect(book).toBeVisible();
  await book.click();
  await expect(page.getByTestId('booking-success')).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // ── /me on the phone: the booking card with its actions fits the screen.
  await page.goto('/me');
  await expect(page.getByRole('heading', { name: 'Мои бронирования' })).toBeVisible();
  const card = page.getByTestId('my-booking').first();
  await expect(card).toBeVisible();
  await expect(card).toContainText('Большой зал');
  const cancel = card.getByRole('button', { name: 'Отменить' });
  await expect(cancel).toBeVisible();
  const cardBox = await card.boundingBox();
  const cancelBox = await cancel.boundingBox();
  expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(390);
  expect(cancelBox!.x + cancelBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
  await expectNoHorizontalOverflow(page);
});
