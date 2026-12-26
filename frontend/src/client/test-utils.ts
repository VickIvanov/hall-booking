/** Test fixtures and a tiny routed fetch mock for the client pages (test-only module). */
import { vi } from 'vitest';
import type {
  AvailabilitySlot,
  HallAvailability,
  MyBookingDto,
  PublicBusinessDto,
  QuoteResponse,
} from '@hb/shared';

export const TZ = 'Europe/Moscow';
export const DATE = '2030-01-15';
export const HALL_ID = '11111111-1111-4111-8111-111111111111';
export const HALL2_ID = '22222222-2222-4222-8222-222222222222';
export const BUSINESS_ID = '33333333-3333-4333-8333-333333333333';

/** Moscow local "HH:MM" on DATE → UTC ISO (Moscow is UTC+3 all year). */
export function at(hm: string, date = DATE): string {
  const [h, m] = hm.split(':').map(Number) as [number, number];
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMinutes(h * 60 + m - 180);
  return d.toISOString().replace('.000Z', 'Z');
}

/** Grid of `step`-minute slots from `from` to `to` (local); `unavailable` = local start times that are taken. */
export function makeSlots(
  from: string,
  to: string,
  opts: { step?: number; unavailable?: string[]; price?: (hm: string) => number; date?: string } = {},
): AvailabilitySlot[] {
  const step = opts.step ?? 30;
  const toMin = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  const toHm = (min: number) =>
    `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  const slots: AvailabilitySlot[] = [];
  for (let t = toMin(from); t + step <= toMin(to); t += step) {
    const hm = toHm(t);
    slots.push({
      starts_at: at(hm, opts.date),
      ends_at: at(toHm(t + step), opts.date),
      available: !(opts.unavailable ?? []).includes(hm),
      price_per_hour: opts.price ? opts.price(hm) : 150000,
    });
  }
  return slots;
}

export function business(overrides: Partial<PublicBusinessDto> = {}): PublicBusinessDto {
  return {
    id: BUSINESS_ID,
    name: 'Студия Тест',
    slug: 'test',
    timezone: TZ,
    currency: 'RUB',
    cancel_policy_hours: 24,
    locations: [{ id: '44444444-4444-4444-8444-444444444444', name: 'Основная', address: 'ул. Тестовая, 1' }],
    halls: [
      {
        id: HALL_ID,
        location_id: '44444444-4444-4444-8444-444444444444',
        name: 'Большой зал',
        description: 'Зеркала, станок',
        capacity: 20,
        area_m2: 80,
        base_price_per_hour: 150000,
        min_duration_min: 60,
        slot_step_min: 30,
        working_hours: [],
      },
      {
        id: HALL2_ID,
        location_id: '44444444-4444-4444-8444-444444444444',
        name: 'Малый зал',
        description: null,
        capacity: null,
        area_m2: null,
        base_price_per_hour: 100000,
        min_duration_min: 60,
        slot_step_min: 30,
        working_hours: [],
      },
    ],
    ...overrides,
  };
}

export function hallAvailability(hallId: string, slots: AvailabilitySlot[]): HallAvailability {
  const first = slots[0];
  const last = slots[slots.length - 1];
  return {
    hall_id: hallId,
    open: first && last ? [{ starts_at: first.starts_at, ends_at: last.ends_at }] : [],
    busy: slots.filter((s) => !s.available).map((s) => ({ starts_at: s.starts_at, ends_at: s.ends_at })),
    slots,
  };
}

export function quoteFor(body: { hall_id: string; starts_at: string; ends_at: string; promo_code?: string }) {
  const minutes = (Date.parse(body.ends_at) - Date.parse(body.starts_at)) / 60_000;
  const subtotal = Math.round((150000 * minutes) / 60);
  const promo = body.promo_code === 'SALE10' ? Math.round(subtotal / 10) : 0;
  const quote: QuoteResponse = {
    hall_id: body.hall_id,
    starts_at: body.starts_at,
    ends_at: body.ends_at,
    duration_min: minutes,
    breakdown: {
      currency: 'RUB',
      lines: [
        {
          starts_at: body.starts_at,
          ends_at: body.ends_at,
          minutes,
          price_per_hour: 150000,
          amount: subtotal,
          rule_id: null,
          rule_name: null,
        },
      ],
      subtotal,
      duration_discount: null,
      promo: promo
        ? { id: '55555555-5555-4555-8555-555555555555', code: 'SALE10', percent: 10, amount: promo }
        : null,
      total: subtotal - promo,
    },
    total: subtotal - promo,
    promo_error: body.promo_code && !promo ? 'Промокод не найден' : null,
    promo_error_reason: body.promo_code && !promo ? 'not_found' : null,
  };
  return quote;
}

export function myBooking(overrides: Partial<MyBookingDto> = {}): MyBookingDto {
  return {
    id: '66666666-6666-4666-8666-666666666666',
    business: { id: BUSINESS_ID, name: 'Студия Тест', slug: 'test', timezone: TZ },
    hall: { id: HALL_ID, name: 'Большой зал' },
    starts_at: at('10:00'),
    ends_at: at('11:00'),
    status: 'confirmed',
    payment_status: 'unpaid',
    total_price: 150000,
    comment: null,
    can_cancel: true,
    cancel_deadline: at('10:00', '2030-01-14'),
    cancelled_at: null,
    created_at: '2029-12-01T10:00:00Z',
    ...overrides,
  };
}

export const ME = {
  user: { id: '77777777-7777-4777-8777-777777777777', phone: '+79990000001', name: 'Анна' },
  memberships: [],
};

type Handler = (req: { url: URL; method: string; body: unknown }) => { status?: number; body?: unknown };
export interface Route {
  method: string;
  path: string | RegExp;
  handler: Handler;
}

export const json = (body: unknown, status = 200) => ({ status, body });
export const apiError = (status: number, code: string, message: string) => ({
  status,
  body: { error: { code, message } },
});

/** Stubs global fetch; unmatched requests fail the test loudly with 599. */
export function mockApi(routes: Route[]) {
  const calls: { method: string; path: string; body: unknown; search: string }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body, search: url.search });
    const route = routes.find(
      (r) =>
        r.method === method &&
        (typeof r.path === 'string' ? r.path === url.pathname : r.path.test(url.pathname)),
    );
    if (!route) return new Response(`unmatched ${method} ${url.pathname}`, { status: 599 });
    const res = route.handler({ url, method, body });
    return new Response(res.body === undefined ? null : JSON.stringify(res.body), {
      status: res.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}
