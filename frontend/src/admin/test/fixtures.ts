import type { BookingDto, BusinessDto, HallDto, PriceBreakdown } from '@hb/shared';

export const BID = '11111111-1111-4111-8111-111111111111';
export const HALL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const HALL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const LOC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

export function business(over: Partial<BusinessDto> = {}): BusinessDto {
  return {
    id: BID,
    name: 'Студия',
    slug: 'studio',
    timezone: 'Europe/Moscow',
    currency: 'RUB',
    cancel_policy_hours: 0,
    created_at: '2029-01-01T00:00:00Z',
    role: 'owner',
    public_url: 'http://localhost:8080/b/studio',
    ...over,
  };
}

const everyDay = (opens: string, closes: string) =>
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at: opens, closes_at: closes }));

export function hall(over: Partial<HallDto> = {}): HallDto {
  return {
    id: HALL_A,
    location_id: LOC,
    name: 'Большой зал',
    description: null,
    capacity: 20,
    area_m2: 80,
    base_price_per_hour: 150_000,
    min_duration_min: 60,
    slot_step_min: 30,
    is_active: true,
    sort_order: 0,
    working_hours: everyDay('09:00', '23:00'),
    ...over,
  };
}

export function breakdown(total = 300_000): PriceBreakdown {
  return {
    currency: 'RUB',
    lines: [
      {
        starts_at: '2030-01-07T07:00:00Z',
        ends_at: '2030-01-07T09:00:00Z',
        minutes: 120,
        price_per_hour: total / 2,
        amount: total,
        rule_id: null,
        rule_name: null,
      },
    ],
    subtotal: total,
    duration_discount: null,
    promo: null,
    total,
  };
}

let seq = 0;
export function booking(over: Partial<BookingDto> = {}): BookingDto {
  seq += 1;
  return {
    id: `dddddddd-dddd-4ddd-8ddd-${String(seq).padStart(12, '0')}`,
    business_id: BID,
    hall_id: HALL_A,
    client_user_id: null,
    client_name: 'Анна',
    client_phone: '+79991234567',
    // 2030-01-07 is a Monday; 10:00–12:00 Moscow time.
    starts_at: '2030-01-07T07:00:00Z',
    ends_at: '2030-01-07T09:00:00Z',
    status: 'confirmed',
    payment_status: 'unpaid',
    total_price: 300_000,
    price_breakdown: breakdown(),
    promo_code_id: null,
    source: 'admin',
    external_ref: null,
    series_id: null,
    comment: null,
    version: 1,
    cancelled_at: null,
    cancel_reason: null,
    cancelled_by: null,
    created_at: '2029-12-01T10:00:00Z',
    updated_at: '2029-12-01T10:00:00Z',
    ...over,
  };
}
