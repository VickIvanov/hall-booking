/**
 * Idempotent demo seed (`npm run seed`; also run by docker compose on every backend start).
 * The demo business is detected by slug; if it is already there, only the mock-CRM endpoint is (re)ensured.
 *
 * Creates «Студия Ипанема (демо)»: demo owner (phone +7 999 000-00-00, code 0000), 1 location, 5 halls with
 * working hours, price rules (weekday / weekend / time of day + hall-specific rules), duration discounts, promo
 * codes, the webhook endpoint → mock CRM, and a few bookings created through the booking service (so outbox events
 * are emitted and the mock CRM receives them once the worker runs).
 */
import { DateTime } from 'luxon';
import { type Config, loadConfig } from '../src/config';
import { createDb, type Trx } from '../src/db/index';
import { withTx } from '../src/lib/tx';
import type { Db } from '../src/db/index';
import { containingOpenInterval } from '../src/modules/bookings/local-time';
import { createBooking } from '../src/modules/bookings/service';
import { ensureMockCrmEndpoint, writeMockCrmLink } from '../src/modules/integrations/demo';
import { loadPricingData, priceFor } from '../src/modules/pricing/engine';

const DEMO_SLUG = 'ipanema-demo';
const DEMO_OWNER_PHONE = '+79990000000';
const TZ = 'Europe/Moscow';
const rub = (v: number) => v * 100;

const ALL = [1, 2, 3, 4, 5, 6, 7];
const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKEND = [6, 7];

interface HallSeed {
  name: string;
  description: string;
  capacity: number;
  area_m2: number;
  base: number;
  min: number;
  step: number;
  hours: [weekdays: number[], opens: string, closes: string][];
}

const HALLS: HallSeed[] = [
  {
    name: 'Большой зал',
    description: 'Зеркала во всю стену, балетные станки, звук 2 кВт',
    capacity: 30,
    area_m2: 120,
    base: 2500,
    min: 60,
    step: 30,
    hours: [[ALL, '08:00', '23:00']],
  },
  {
    name: 'Малый зал',
    description: 'Для индивидуальных занятий и репетиций',
    capacity: 8,
    area_m2: 35,
    base: 1200,
    min: 60,
    step: 30,
    hours: [[ALL, '08:00', '23:00']],
  },
  {
    name: 'Зал «Латина»',
    description: 'Паркет, подходит для парных танцев',
    capacity: 16,
    area_m2: 70,
    base: 1800,
    min: 60,
    step: 30,
    hours: [
      [WEEKDAYS, '10:00', '22:00'],
      [WEEKEND, '09:00', '21:00'],
    ],
  },
  {
    name: 'Йога-студия',
    description: 'Коврики и пледы, приглушённый свет',
    capacity: 12,
    area_m2: 50,
    base: 1500,
    min: 60,
    step: 30,
    hours: [
      [ALL, '07:00', '12:00'],
      [ALL, '17:00', '22:00'],
    ],
  },
  {
    name: 'Студия звукозаписи',
    description: 'Круглосуточно, бронирование от 2 часов',
    capacity: 4,
    area_m2: 20,
    base: 2000,
    min: 120,
    step: 60,
    hours: [[ALL, '00:00', '24:00']],
  },
];

async function seedBusiness(trx: Trx, config: Config): Promise<string> {
  const owner = await trx
    .insertInto('users')
    .values({ phone: DEMO_OWNER_PHONE, name: 'Демо-администратор' })
    .onConflict((oc) => oc.column('phone').doUpdateSet({ phone: DEMO_OWNER_PHONE }))
    .returning('id')
    .executeTakeFirstOrThrow();

  const business = await trx
    .insertInto('businesses')
    .values({ name: 'Студия Ипанема (демо)', slug: DEMO_SLUG, timezone: TZ, cancel_policy_hours: 2 })
    .returning(['id', 'timezone'])
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('business_members')
    .values({ business_id: business.id, user_id: owner.id, role: 'owner' })
    .execute();
  const location = await trx
    .insertInto('locations')
    .values({ business_id: business.id, name: 'Основная локация', address: 'Москва, ул. Примерная, 1' })
    .returning('id')
    .executeTakeFirstOrThrow();

  const hallIds: string[] = [];
  for (const [i, h] of HALLS.entries()) {
    const hall = await trx
      .insertInto('halls')
      .values({
        business_id: business.id,
        location_id: location.id,
        name: h.name,
        description: h.description,
        capacity: h.capacity,
        area_m2: h.area_m2,
        base_price_per_hour: rub(h.base),
        min_duration_min: h.min,
        slot_step_min: h.step,
        sort_order: i,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    hallIds.push(hall.id);
    const rows = h.hours.flatMap(([days, opens, closes]) =>
      days.map((weekday) => ({ hall_id: hall.id, weekday, opens_at: opens, closes_at: closes })),
    );
    await trx.insertInto('hall_working_hours').values(rows).execute();
  }
  const [big, small, latina, yoga] = hallIds as [string, string, string, string, string];

  const rule = (
    name: string,
    hallId: string | null,
    weekdays: number[],
    from: string,
    to: string,
    price: number,
    priority = 0,
  ) => ({
    business_id: business.id,
    hall_id: hallId,
    name,
    weekdays,
    time_from: from,
    time_to: to,
    price_per_hour: rub(price),
    priority,
  });
  await trx
    .insertInto('price_rules')
    .values([
      rule('Утро будни', null, WEEKDAYS, '07:00', '12:00', 1000),
      rule('Вечер будни (пик)', null, WEEKDAYS, '18:00', '23:00', 2200),
      rule('Выходные днём', null, WEEKEND, '10:00', '20:00', 2000),
      rule('Большой зал — пик', big, WEEKDAYS, '18:00', '23:00', 3500),
      rule('Малый зал — поздний вечер', small, ALL, '21:00', '23:00', 900, 10),
    ])
    .execute();
  await trx
    .insertInto('duration_discounts')
    .values([
      { business_id: business.id, hall_id: null, min_duration_min: 180, percent: 10 },
      { business_id: business.id, hall_id: null, min_duration_min: 300, percent: 15 },
    ])
    .execute();
  await trx
    .insertInto('promo_codes')
    .values([
      { business_id: business.id, code: 'DEMO10', percent: 10, max_uses: 1000 },
      { business_id: business.id, code: 'MINUS500', amount: rub(500) },
    ])
    .execute();

  // Endpoint first, so the demo bookings below are delivered to the mock CRM by the worker.
  await linkMockCrm(trx, config, business.id);

  const now = new Date();
  const at = (dayOffset: number, hhmm: string) => {
    const [hour, minute] = hhmm.split(':').map(Number) as [number, number];
    return DateTime.now()
      .setZone(TZ)
      .startOf('day')
      .plus({ days: dayOffset })
      .set({ hour, minute })
      .toJSDate();
  };
  const demo: [
    hall: string,
    day: number,
    from: string,
    to: string,
    name: string,
    phone: string,
    paid: boolean,
  ][] = [
    [big, 1, '10:00', '12:00', 'Анна (демо)', '+79990000101', true],
    [big, 1, '19:00', '21:00', 'Команда «Сальса» (демо)', '+79990000102', false],
    [small, 1, '18:00', '19:30', 'Игорь (демо)', '+79990000103', false],
    [latina, 2, '12:00', '14:00', 'Мария (демо)', '+79990000104', true],
    [yoga, 2, '08:00', '09:00', 'Йога-группа (демо)', '+79990000105', false],
  ];
  for (const [hallId, day, from, to, clientName, clientPhone, paid] of demo) {
    await createBooking(trx, {
      business,
      hallId,
      start: at(day, from),
      end: at(day, to),
      clientName,
      clientPhone,
      status: 'confirmed',
      paymentStatus: paid ? 'paid' : 'unpaid',
      source: 'admin',
      createdBy: owner.id,
      now,
    });
  }
  return business.id;
}

async function linkMockCrm(trx: Trx | Db, config: Config, businessId: string): Promise<void> {
  const link = await ensureMockCrmEndpoint(trx, config, businessId);
  if (config.MOCK_CRM_SHARED_FILE) await writeMockCrmLink(config.MOCK_CRM_SHARED_FILE, link);
}

/**
 * Past bookings for the last three weeks plus today (paid / unpaid / a few cancelled), so analytics and today's
 * calendar are not empty on first view. Inserted directly — they are history: the API refuses past times and
 * history must not be pushed to the CRM as new events. Skipped when the business already has past bookings.
 */
async function seedHistory(trx: Trx, businessId: string): Promise<number> {
  const startOfToday = DateTime.now().setZone(TZ).startOf('day');
  const past = await trx
    .selectFrom('bookings')
    .select('id')
    .where('business_id', '=', businessId)
    .where('starts_at', '<', startOfToday.toJSDate())
    .executeTakeFirst();
  if (past) return 0;
  const halls = await trx
    .selectFrom('halls')
    .selectAll()
    .where('business_id', '=', businessId)
    .orderBy('sort_order')
    .execute();
  const pricing = await loadPricingData(trx, businessId);
  const workingHours = await trx
    .selectFrom('hall_working_hours')
    .selectAll()
    .where(
      'hall_id',
      'in',
      halls.map((h) => h.id),
    )
    .execute();
  // [start, duration h] per hall; rotated per day so the week looks lived-in.
  const pattern: [string, number][] = [
    ['09:00', 2],
    ['12:00', 1],
    ['18:00', 2],
    ['20:30', 1.5],
  ];
  let n = 0;
  for (let day = -21; day <= 0; day += 1) {
    const date = startOfToday.plus({ days: day });
    for (const [hi, hall] of halls.entries()) {
      for (const [pi, [hm, hours]] of pattern.entries()) {
        const k = (day + 30) * 7 + hi * 3 + pi;
        if (k % 3 === 0) continue; // skip a third of the slots
        const [h, m] = hm.split(':').map(Number) as [number, number];
        const start = date.set({ hour: h, minute: m });
        const end = start.plus({ minutes: hours * 60 });
        const hallHours = workingHours.filter((x) => x.hall_id === hall.id);
        if (!containingOpenInterval(hallHours, start.toJSDate(), end.toJSDate(), TZ)) continue;
        const cancelled = k % 11 === 0;
        const breakdown = priceFor(TZ, hall, start.toJSDate(), end.toJSDate(), pricing, null);
        await trx
          .insertInto('bookings')
          .values({
            business_id: businessId,
            hall_id: hall.id,
            client_name: `Клиент ${(k % 17) + 1} (история)`,
            client_phone: `+7999100${String(k % 10000).padStart(4, '0')}`,
            starts_at: start.toJSDate(),
            ends_at: end.toJSDate(),
            status: cancelled ? 'cancelled' : 'confirmed',
            payment_status: cancelled ? 'unpaid' : k % 4 === 0 ? 'unpaid' : 'paid',
            total_price: breakdown.total,
            price_breakdown: breakdown,
            source: k % 5 === 0 ? 'client' : 'admin',
            cancelled_at: cancelled ? start.minus({ days: 1 }).toJSDate() : null,
            cancelled_by: cancelled ? 'client' : null,
            created_at: start.minus({ days: 3 }).toJSDate(),
          })
          // DO NOTHING also covers the exclusion constraint: never collide with bookings the demo already has.
          .onConflict((oc) => oc.doNothing())
          .returning('id')
          .execute()
          .then((rows) => (n += rows.length));
      }
    }
  }
  return n;
}

const config = loadConfig();
const db = createDb(config.DATABASE_URL, { max: 2, ssl: config.DATABASE_SSL });
try {
  const existing = await db
    .selectFrom('businesses')
    .select('id')
    .where('slug', '=', DEMO_SLUG)
    .executeTakeFirst();
  if (existing) {
    await linkMockCrm(db, config, existing.id);
    console.log('[seed] demo business already present');
  } else {
    await withTx(db, (trx) => seedBusiness(trx, config));
    console.log(
      `[seed] demo business created: /b/${DEMO_SLUG}; admin login ${DEMO_OWNER_PHONE}, code ${config.OTP_TEST_CODE}`,
    );
  }
  const id =
    existing?.id ??
    (await db.selectFrom('businesses').select('id').where('slug', '=', DEMO_SLUG).executeTakeFirstOrThrow())
      .id;
  const added = await withTx(db, (trx) => seedHistory(trx, id));
  if (added) console.log(`[seed] ${added} past bookings added for analytics`);
} finally {
  await db.destroy();
}
