/**
 * Client journey (ТЗ 3.4) on two fresh businesses of different owners:
 *  public link → halls, free/busy time and prices (incl. a booking crossing two tariff intervals) → inline phone
 *  login (0000) → booking → the same client books in a SECOND business → /me lists both → cancel one (time freed);
 *  cancel policy and ownership are enforced by the API.
 */
import { expect, test } from '@playwright/test';
import { loginWithCode, randomFutureDate, randomPhone } from './helpers';
import { type BookingDto, everyDay, mskIso, Owner, uniqueTag } from './fixtures';

interface MyBooking {
  id: string;
  status: string;
  can_cancel: boolean;
  total_price: number;
  business: { id: string; name: string };
  hall: { name: string };
}

const rub = (s: string) => new RegExp(`^${s.replace(' ', '\\s')}\\s₽$`);

test('client books in two businesses, sees both in /me and cancels one', async ({ page, request }) => {
  test.setTimeout(90_000);
  const tag = uniqueTag();

  // ── Business A: hall «Зал Альфа» 1000 ₽/h, evening 18–22 at 2000 ₽/h, 30-day cancel policy, one admin booking.
  const ownerA = await Owner.create(request);
  const bizA = await ownerA.createBusiness(`Студия Альфа ${tag}`);
  await ownerA.patch(`/businesses/${bizA.id}`, { cancel_policy_hours: 720 });
  const hallA = await ownerA.createHall(bizA.id, {
    name: 'Зал Альфа',
    base_price_per_hour: 100_000,
    working_hours: everyDay('09:00', '22:00'),
  });
  await ownerA.post(`/businesses/${bizA.id}/price-rules`, {
    hall_id: hallA.id,
    name: 'Вечер',
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    time_from: '18:00',
    time_to: '22:00',
    price_per_hour: 200_000,
  });
  // Within the 30-day cancel window, so the client can't cancel it online.
  const dateA = randomFutureDate(3, 20);
  const secretName = `Секретный ${tag}`;
  const secretPhone = randomPhone();
  await ownerA.post(`/businesses/${bizA.id}/bookings`, {
    hall_id: hallA.id,
    starts_at: mskIso(dateA, '12:00'),
    ends_at: mskIso(dateA, '13:00'),
    client_name: secretName,
    client_phone: secretPhone,
  });

  // ── Business B (another owner): hall «Зал Бета» 1500 ₽/h, no cancel policy.
  const ownerB = await Owner.create(request);
  const bizB = await ownerB.createBusiness(`Студия Бета ${tag}`);
  await ownerB.createHall(bizB.id, {
    name: 'Зал Бета',
    base_price_per_hour: 150_000,
    working_hours: everyDay('10:00', '20:00'),
  });
  const dateB = randomFutureDate(40, 60);

  // ── Public page of A: business, hall, free/busy and prices.
  await page.goto(`/b/${bizA.slug}?date=${dateA}`);
  await expect(page.getByRole('heading', { name: bizA.name })).toBeVisible();
  await expect(page.getByText('Зал Альфа').first()).toBeVisible();
  await expect(page.getByTestId('slot-10:00')).toHaveAccessibleName(/^10:00, свободно, 1\s000\s₽ в час$/);
  await expect(page.getByTestId('slot-18:00')).toHaveAccessibleName(/^18:00, свободно, 2\s000\s₽ в час$/);
  for (const t of ['12:00', '12:30']) {
    await expect(page.getByTestId(`slot-${t}`)).toBeDisabled();
    await expect(page.getByTestId(`slot-${t}`)).toHaveAccessibleName(new RegExp(`^${t}, занято`));
  }
  // No other client's personal data on the public page or in the public API.
  await expect(page.getByText(secretName)).toHaveCount(0);
  const availability = await (
    await request.get(`/api/v1/public/${bizA.slug}/availability?date=${dateA}`)
  ).text();
  expect(availability).not.toContain(secretName);
  expect(availability).not.toContain(secretPhone.slice(2));

  // 17:00–19:00 crosses the 18:00 tariff boundary: 1 h × 1000 + 1 h × 2000 = 3000 ₽ (server quote).
  await page.getByTestId('slot-17:00').click();
  await page.getByTestId('slot-18:30').click();
  await expect(page.getByTestId('duration')).toHaveText('2 ч');
  await expect(page.getByTestId('total')).toHaveText(rub('3 000'));
  const breakdown = page.getByTestId('price-breakdown');
  await expect(breakdown).toContainText(/17:00–18:00 · 1\s000\s₽\/ч/);
  await expect(breakdown).toContainText(/18:00–19:00 · 2\s000\s₽\/ч · Вечер/);

  const clientPhone = randomPhone();
  await loginWithCode(page, clientPhone);
  await page.getByLabel('Ваше имя').fill('Клиент Двух Студий');
  const createdA = page.waitForResponse(
    (r) => r.url().endsWith(`/public/${bizA.slug}/bookings`) && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: /^Забронировать за 3\s000\s₽$/ }).click();
  const resA = await createdA;
  expect(resA.status()).toBe(201);
  const bookingA = (await resA.json()) as MyBooking;
  expect(bookingA.total_price).toBe(300_000);
  expect(bookingA.status).toBe('confirmed');
  await expect(page.getByTestId('booking-success')).toBeVisible();

  // The booked time is now busy for everyone.
  await page.goto(`/b/${bizA.slug}?date=${dateA}`);
  await expect(page.getByTestId('slot-17:00')).toBeDisabled();
  await expect(page.getByTestId('slot-18:30')).toBeDisabled();
  await expect(page.getByTestId('slot-19:00')).toBeEnabled();

  // ── Same client (already logged in, name known) books in business B.
  await page.goto(`/b/${bizB.slug}?date=${dateB}`);
  await expect(page.getByRole('heading', { name: bizB.name })).toBeVisible();
  await expect(page.getByTestId('slot-11:00')).toHaveAccessibleName(/1\s500\s₽ в час$/);
  await page.getByTestId('slot-11:00').click();
  await expect(page.getByTestId('total')).toHaveText(rub('1 500'));
  await expect(page.getByLabel('Ваше имя')).toHaveCount(0);
  const createdB = page.waitForResponse(
    (r) => r.url().endsWith(`/public/${bizB.slug}/bookings`) && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: /^Забронировать за 1\s500\s₽$/ }).click();
  const resB = await createdB;
  expect(resB.status()).toBe(201);
  const bookingB = (await resB.json()) as MyBooking;
  await expect(page.getByTestId('booking-success')).toBeVisible();

  // ── /me: both businesses in one cabinet.
  await page.goto('/me');
  await expect(page.getByRole('heading', { name: 'Мои бронирования' })).toBeVisible();
  const cards = page.getByTestId('my-booking');
  await expect(cards).toHaveCount(2);
  const cardA = cards.filter({ hasText: bizA.name });
  const cardB = cards.filter({ hasText: bizB.name });
  await expect(cardA).toContainText('Зал Альфа');
  await expect(cardA).toContainText('Подтверждено');
  await expect(cardA).toContainText(/3\s000\s₽/);
  await expect(cardB).toContainText('Зал Бета');
  await expect(cardB).toContainText('Подтверждено');
  await expect(page.getByText('Все студии')).toBeVisible();

  // A: inside the 30-day policy → no online cancel (UI) and the API refuses too.
  await expect(cardA.getByRole('button', { name: 'Отменить' })).toHaveCount(0);
  await expect(cardA).toContainText('Срок онлайн-отмены истёк');
  const token = await page.evaluate(() => localStorage.getItem('hb.session'));
  expect(token).toBeTruthy();
  const clientAuth = { Authorization: `Bearer ${token}` };
  const refused = await request.post(`/api/v1/me/bookings/${bookingA.id}/cancel`, {
    headers: clientAuth,
    data: {},
  });
  expect(refused.status()).toBe(422);
  expect((await refused.json()).error.code).toBe('CANCEL_POLICY');

  // Another user can't cancel the client's booking (not visible to them at all).
  const foreign = await request.post(`/api/v1/me/bookings/${bookingB.id}/cancel`, {
    headers: ownerA.headers,
    data: {},
  });
  expect(foreign.status()).toBe(404);

  // B: cancel from the cabinet.
  await cardB.getByRole('button', { name: 'Отменить' }).click();
  const modal = page.getByRole('dialog', { name: 'Отменить бронирование?' });
  await expect(modal).toContainText(bizB.name);
  await modal.getByLabel('Причина (необязательно)').fill('Планы изменились');
  await modal.getByRole('button', { name: 'Отменить бронирование' }).click();
  await expect(modal).toBeHidden();
  await expect(cardB).toContainText('Отменено');
  await expect(cardB.getByRole('button', { name: 'Отменить' })).toHaveCount(0);
  await expect(cardA).toContainText('Подтверждено');

  const mine = (await (
    await request.get('/api/v1/me/bookings?scope=all', { headers: clientAuth })
  ).json()) as { items: MyBooking[] };
  const byId = new Map(mine.items.map((b) => [b.id, b]));
  expect(mine.items).toHaveLength(2);
  expect(byId.get(bookingA.id)?.status).toBe('confirmed');
  expect(byId.get(bookingB.id)?.status).toBe('cancelled');

  // The owner of B sees the cancellation, made by the client.
  const ownerView = await ownerB.get<BookingDto>(`/businesses/${bizB.id}/bookings/${bookingB.id}`);
  expect(ownerView.status).toBe('cancelled');
  expect(ownerView.cancelled_by).toBe('client');
  expect(ownerView.source).toBe('client');

  // Cancelled time is free again on the public page.
  await page.goto(`/b/${bizB.slug}?date=${dateB}`);
  await expect(page.getByTestId('slot-11:00')).toBeEnabled();
  await expect(page.getByTestId('slot-11:00')).toHaveAccessibleName(/^11:00, свободно/);
});
