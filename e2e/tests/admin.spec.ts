/**
 * Admin journey through the UI only, against a fresh admin and business:
 * registration (code 0000) → onboarding with 2 halls → per-hall working hours (two intervals a day) → two price
 * rules → a calendar booking that crosses both price intervals (price checked in the live quote and in the stored
 * booking) → move (price recalculated) → cancel (slot free again) → an overlapping booking is rejected with a clear
 * message (both by the UI and by the API).
 */
import { expect, test, type Page } from '@playwright/test';
import { TOKEN_STORAGE_KEY, loginWithCode, randomFutureDate, randomPhone } from './helpers';

/** formatRub output, e.g. "3 500 ₽" with a (narrow) no-break space. */
const rub = (n: number, exact = false) => {
  const body = `${n.toLocaleString('en-US').replace(/,/g, '\\s')}\\s₽`;
  return new RegExp(exact ? `^${body}$` : body);
};

async function pickOption(page: Page, label: string, option: string) {
  await page.getByRole('textbox', { name: label, exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

const cell = (page: Page, hall: string, hm: string) =>
  page.getByRole('button', { name: `Забронировать ${hall} в ${hm}`, exact: true });

test('admin: register → onboarding with 2 halls → hours → price rules → book across tariffs → move → cancel → overlap', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const BIG = `Большой ${stamp % 100000}`;
  const SMALL = `Малый ${stamp % 100000}`;

  // 1. Registration + onboarding: business, two halls with their own base prices, preset hours.
  await page.goto('/admin/login');
  await loginWithCode(page, randomPhone());
  await expect(page).toHaveURL(/\/admin\/onboarding/);
  await page.getByLabel('Название студии или бизнеса').fill(`Админ E2E ${stamp}`);
  await page.getByRole('button', { name: 'Далее' }).click();

  await page.getByLabel('Название зала 1').fill(BIG);
  await page.getByLabel('Цена зала 1').fill('1200');
  await page.getByRole('button', { name: 'Ещё зал' }).click();
  await page.getByLabel('Название зала 2').fill(SMALL);
  await page.getByLabel('Цена зала 2').fill('800');
  await page.getByRole('button', { name: 'Далее' }).click();

  await expect(page.getByRole('radio', { name: /Каждый день 09–23/ })).toBeChecked();
  await page.getByRole('button', { name: 'Создать' }).click();
  await expect(page.getByText(/Залов создано: 2/)).toBeVisible();
  await page.getByRole('button', { name: 'Перейти в календарь' }).click();
  await expect(page).toHaveURL(/\/admin\/[0-9a-f-]{36}\/calendar/);
  const bid = /\/admin\/([0-9a-f-]{36})\//.exec(page.url())![1]!;
  const token = await page.evaluate((k) => localStorage.getItem(k), TOKEN_STORAGE_KEY);
  expect(token).toBeTruthy();
  const auth = { Authorization: `Bearer ${token}` };

  // 2. Halls list shows both; the small hall gets a split schedule: 10–14 and 15–21 every day.
  await page.getByRole('link', { name: 'Залы' }).click();
  await expect(page.getByText(BIG)).toBeVisible();
  await expect(page.getByText(SMALL)).toBeVisible();
  await page.getByText(SMALL).click();
  await expect(page.getByRole('heading', { name: SMALL })).toBeVisible();

  await pickOption(page, 'Пн открытие 1', '10:00');
  await pickOption(page, 'Пн закрытие 1', '14:00');
  await page.getByRole('button', { name: 'Добавить интервал: Понедельник' }).click();
  await expect(page.getByRole('textbox', { name: 'Пн открытие 2', exact: true })).toHaveValue('15:00');
  await pickOption(page, 'Пн закрытие 2', '21:00');
  await page.getByRole('button', { name: 'Скопировать Понедельник на все дни' }).click();
  await expect(page.getByRole('textbox', { name: 'Вс открытие 2', exact: true })).toHaveValue('15:00');
  await expect(page.getByRole('textbox', { name: 'Вс закрытие 2', exact: true })).toHaveValue('21:00');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByText('Изменения сохранены')).toBeVisible();

  const hallsRes = await (await request.get(`/api/v1/businesses/${bid}/halls`, { headers: auth })).json();
  const halls = (Array.isArray(hallsRes) ? hallsRes : hallsRes.items) as {
    id: string;
    name: string;
    base_price_per_hour: number;
    working_hours: { weekday: number; opens_at: string; closes_at: string }[];
  }[];
  const big = halls.find((h) => h.name === BIG)!;
  const small = halls.find((h) => h.name === SMALL)!;
  expect(big.base_price_per_hour).toBe(120_000);
  expect(small.base_price_per_hour).toBe(80_000);
  for (let wd = 1; wd <= 7; wd++) {
    expect(
      small.working_hours
        .filter((w) => w.weekday === wd)
        .map((w) => `${w.opens_at.slice(0, 5)}-${w.closes_at.slice(0, 5)}`)
        .sort(),
    ).toEqual(['10:00-14:00', '15:00-21:00']);
    expect(big.working_hours.filter((w) => w.weekday === wd)).toHaveLength(1);
  }

  // 3. Price rules for the big hall: day 09–18 = 1000 ₽/h, evening 18–23 = 2500 ₽/h, every day.
  await page.getByRole('link', { name: 'Тарифы' }).click();
  const addRule = async (name: string, from: string, to: string, price: string) => {
    await page.getByRole('button', { name: 'Добавить тариф' }).click();
    const dialog = page.getByRole('dialog', { name: 'Новый тариф' });
    await dialog.getByLabel('Название').fill(name);
    await dialog.getByRole('textbox', { name: 'Зал' }).click();
    await page.getByRole('option', { name: BIG, exact: true }).click();
    await dialog.getByRole('button', { name: 'Все', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'С', exact: true }).click();
    await page.getByRole('option', { name: from, exact: true }).click();
    await dialog.getByRole('textbox', { name: 'До', exact: true }).click();
    await page.getByRole('option', { name: to, exact: true }).click();
    await dialog.getByLabel('Цена за час').fill(price);
    await dialog.getByRole('button', { name: 'Сохранить' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('row', { name: new RegExp(name) })).toContainText(`${from}–${to}`);
  };
  await addRule('Дневной', '09:00', '18:00', '1000');
  await addRule('Вечерний', '18:00', '23:00', '2500');
  await expect(
    page.getByRole('row', { name: /Вечерний/ }).getByRole('cell', { name: rub(2500, true) }),
  ).toBeVisible();
  await expect(
    page.getByRole('row', { name: /Дневной/ }).getByRole('cell', { name: rub(1000, true) }),
  ).toBeVisible();
  await expect(page.getByRole('row', { name: /Вечерний/ })).toContainText('Ежедневно');

  // 4. Calendar: hours are respected per hall.
  const date = randomFutureDate();
  await page.goto(`/admin/${bid}/calendar?date=${date}`);
  await expect(cell(page, BIG, '09:00')).toBeVisible();
  await expect(cell(page, SMALL, '10:00')).toBeVisible();
  await expect(cell(page, SMALL, '09:00')).toHaveCount(0); // closed before 10
  await expect(cell(page, SMALL, '14:00')).toHaveCount(0); // break 14–15
  await expect(cell(page, SMALL, '15:00')).toBeVisible();
  await expect(cell(page, SMALL, '21:00')).toHaveCount(0); // closed after 21

  // 5. Booking 17:00–19:00 crosses the two tariffs: 1 h × 1000 + 1 h × 2500 = 3500 ₽.
  await cell(page, BIG, '17:00').click();
  const modal = page.getByRole('dialog', { name: 'Новое бронирование' });
  await modal.getByRole('textbox', { name: 'Длительность' }).click();
  await page.getByRole('option', { name: '2 ч (до 19:00)' }).click();
  await modal.getByLabel('Телефон').fill('+79990002233');
  await modal.getByLabel('Имя').fill('Клиент тарифов');
  await expect(modal.getByTestId('price-total')).toHaveText(rub(3500, true));
  await expect(modal).toContainText('17:00–18:00');
  await expect(modal).toContainText('18:00–19:00');
  await expect(modal).toContainText('Дневной');
  await expect(modal).toContainText('Вечерний');
  await modal.getByRole('button', { name: 'Забронировать' }).click();
  await expect(modal).toBeHidden();

  const block = page.getByRole('button', { name: 'Клиент тарифов, 17:00–19:00' });
  await expect(block).toBeVisible();
  await expect(cell(page, BIG, '17:00')).toHaveCount(0);
  await expect(cell(page, BIG, '18:30')).toHaveCount(0);
  await expect(cell(page, BIG, '19:00')).toBeVisible();

  const dayBookings = async () => {
    const from = new Date(`${date}T00:00:00+03:00`).toISOString();
    const to = new Date(`${date}T23:59:59+03:00`).toISOString();
    const res = await request.get(
      `/api/v1/businesses/${bid}/bookings?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      { headers: auth },
    );
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    return (Array.isArray(body) ? body : body.items) as {
      id: string;
      status: string;
      total_price: number;
      starts_at: string;
      ends_at: string;
      hall_id: string;
    }[];
  };
  let stored = (await dayBookings()).filter((b) => b.status !== 'cancelled');
  expect(stored).toHaveLength(1);
  expect(stored[0]!.total_price).toBe(350_000);
  expect(stored[0]!.hall_id).toBe(big.id);

  // 6. Move to 20:00–22:00 (all evening): price is recalculated to 2 × 2500 = 5000 ₽.
  await block.click();
  const drawer = page.getByRole('dialog', { name: 'Бронирование' });
  await expect(drawer).toContainText(rub(3500));
  // At 1280 px the action labels are shown in full (they used to be clipped to «Перенест» / «Подтверд»).
  const clipped = await drawer
    .getByTestId('booking-actions')
    .locator('.mantine-Button-label')
    .evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent));
  expect(clipped).toEqual([]);
  await drawer.getByRole('button', { name: 'Перенести' }).click();
  await drawer.getByRole('textbox', { name: 'Начало' }).click();
  await page.getByRole('option', { name: '20:00', exact: true }).click();
  await expect(drawer.getByRole('textbox', { name: 'Длительность' })).toHaveValue('2 ч (до 22:00)');
  await drawer.getByRole('button', { name: 'Перенести', exact: true }).last().click();
  await expect(page.getByText('Бронирование перенесено')).toBeVisible();
  await expect(drawer).toContainText('20:00–22:00');
  await expect(drawer).toContainText(rub(5000));
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();

  const moved = page.getByRole('button', { name: 'Клиент тарифов, 20:00–22:00' });
  await expect(moved).toBeVisible();
  await expect(page.getByRole('button', { name: 'Клиент тарифов, 17:00–19:00' })).toHaveCount(0);
  await expect(cell(page, BIG, '17:00')).toBeVisible(); // old time freed by the move
  await expect(cell(page, BIG, '20:00')).toHaveCount(0);
  stored = (await dayBookings()).filter((b) => b.status !== 'cancelled');
  expect(stored).toHaveLength(1);
  expect(stored[0]!.total_price).toBe(500_000);

  // 7. Cancel → the slot is free again (UI and API).
  await moved.click();
  await drawer.getByRole('button', { name: 'Отменить бронирование' }).click();
  await page
    .getByRole('dialog', { name: 'Отменить бронирование?' })
    .getByRole('button', { name: 'Отменить бронирование' })
    .click();
  await expect(page.getByText('Бронирование отменено, время освобождено')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(cell(page, BIG, '20:00')).toBeVisible();
  await expect(cell(page, BIG, '21:30')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Клиент тарифов, 20:00–22:00' })).toHaveCount(0);
  const all = await dayBookings();
  expect(all.filter((b) => b.status !== 'cancelled')).toHaveLength(0);

  // A new booking on the freed time is accepted (the DB constraint ignores cancelled bookings).
  const tz = '+03:00';
  const free = await request.post(`/api/v1/businesses/${bid}/bookings`, {
    headers: auth,
    data: {
      hall_id: big.id,
      starts_at: new Date(`${date}T20:00:00${tz}`).toISOString(),
      ends_at: new Date(`${date}T21:00:00${tz}`).toISOString(),
      client_name: 'На освободившееся время',
      client_phone: '+79990003344',
    },
  });
  expect(free.status()).toBe(201);

  // 8. Overlap. API: 20:30–21:30 overlaps 20:00–21:00 → 409 SLOT_TAKEN with a message.
  const overlap = await request.post(`/api/v1/businesses/${bid}/bookings`, {
    headers: auth,
    data: {
      hall_id: big.id,
      starts_at: new Date(`${date}T20:30:00${tz}`).toISOString(),
      ends_at: new Date(`${date}T21:30:00${tz}`).toISOString(),
      client_name: 'Пересечение',
      client_phone: '+79990003355',
    },
  });
  expect(overlap.status()).toBe(409);
  const err = await overlap.json();
  expect(err.error.code).toBe('SLOT_TAKEN');
  expect(String(err.error.message).length).toBeGreaterThan(0);

  // UI: the admin opens the 15:00 form, meanwhile someone else takes 15:30–16:30; submitting shows a clear error.
  await page.reload();
  await expect(page.getByRole('button', { name: 'На освободившееся время, 20:00–21:00' })).toBeVisible();
  await cell(page, BIG, '15:00').click();
  await modal.getByRole('textbox', { name: 'Длительность' }).click();
  await page.getByRole('option', { name: '2 ч (до 17:00)' }).click();
  await modal.getByLabel('Телефон').fill('+79990004455');
  await modal.getByLabel('Имя').fill('Опоздавший');
  await expect(modal.getByTestId('price-total')).toHaveText(rub(2000, true));
  const rival = await request.post(`/api/v1/businesses/${bid}/bookings`, {
    headers: auth,
    data: {
      hall_id: big.id,
      starts_at: new Date(`${date}T15:30:00${tz}`).toISOString(),
      ends_at: new Date(`${date}T16:30:00${tz}`).toISOString(),
      client_name: 'Успевший',
      client_phone: '+79990005566',
    },
  });
  expect(rival.status()).toBe(201);
  await modal.getByRole('button', { name: 'Забронировать' }).click();
  await expect(modal.getByTestId('create-error')).toHaveText(
    'Это время уже занято другим бронированием. Выберите другое время.',
  );
  await expect(modal).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Успевший, 15:30–16:30' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Опоздавший/ })).toHaveCount(0);
  expect((await dayBookings()).filter((b) => b.status !== 'cancelled')).toHaveLength(2);
});
