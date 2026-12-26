/**
 * Client side: public business page data and the personal cabinet (/me) spanning all businesses.
 * A user owns a booking when client_user_id is theirs, or when it was created for their (OTP-verified) phone
 * before they registered (client_user_id IS NULL AND client_phone = user.phone).
 */
import type { MyBookingDto, PublicBusinessDto } from '@hb/shared';
import { pgTimeToHm } from '@hb/shared';
import type { ExpressionBuilder } from 'kysely';
import type { DB, DbOrTrx, Trx } from '../../db/index';
import type { Booking, Business } from '../../db/types';
import type { AuthUser } from '../../types/fastify';
import { errors } from '../../lib/errors';
import { toIso } from '../../lib/mappers';
import { isRefundDue } from './mappers';

const HOUR = 3_600_000;

export async function publicBusiness(db: DbOrTrx, business: Business): Promise<PublicBusinessDto> {
  const [locations, halls] = await Promise.all([
    db
      .selectFrom('locations')
      .select(['id', 'name', 'address'])
      .where('business_id', '=', business.id)
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
    db
      .selectFrom('halls')
      .selectAll()
      .where('business_id', '=', business.id)
      .where('is_active', '=', true)
      .orderBy('sort_order')
      .orderBy('name')
      .orderBy('id')
      .execute(),
  ]);
  const hours = halls.length
    ? await db
        .selectFrom('hall_working_hours')
        .selectAll()
        .where(
          'hall_id',
          'in',
          halls.map((h) => h.id),
        )
        .orderBy('weekday')
        .orderBy('opens_at')
        .execute()
    : [];
  return {
    id: business.id,
    name: business.name,
    slug: business.slug,
    timezone: business.timezone,
    currency: 'RUB',
    cancel_policy_hours: business.cancel_policy_hours,
    locations,
    halls: halls.map((h) => ({
      id: h.id,
      location_id: h.location_id,
      name: h.name,
      description: h.description,
      capacity: h.capacity,
      area_m2: h.area_m2,
      base_price_per_hour: h.base_price_per_hour,
      min_duration_min: h.min_duration_min,
      slot_step_min: h.slot_step_min,
      working_hours: hours
        .filter((w) => w.hall_id === h.id)
        .map((w) => ({
          weekday: w.weekday,
          opens_at: pgTimeToHm(w.opens_at),
          closes_at: pgTimeToHm(w.closes_at),
        })),
    })),
  };
}

/** WHERE clause: bookings owned by the user (see file header). */
export function ownedBy(user: Pick<AuthUser, 'id' | 'phone'>) {
  return (eb: ExpressionBuilder<DB, 'bookings'>) =>
    eb.or([
      eb('bookings.client_user_id', '=', user.id),
      eb.and([eb('bookings.client_user_id', 'is', null), eb('bookings.client_phone', '=', user.phone)]),
    ]);
}

export function cancelDeadline(startsAt: Date, policyHours: number): Date {
  return new Date(startsAt.getTime() - policyHours * HOUR);
}

/** Client may cancel a live booking that has not started, until starts_at − cancel_policy_hours. */
export function canClientCancel(
  booking: Pick<Booking, 'status' | 'starts_at'>,
  policyHours: number,
  now: Date,
) {
  return (
    booking.status !== 'cancelled' &&
    now < booking.starts_at &&
    now.getTime() <= cancelDeadline(booking.starts_at, policyHours).getTime()
  );
}

type MyRow = Booking & {
  b_name: string;
  b_slug: string;
  b_timezone: string;
  b_cancel_policy_hours: number;
  h_name: string;
};

export function toMyBookingDto(row: MyRow, now: Date): MyBookingDto {
  const live = row.status !== 'cancelled';
  return {
    id: row.id,
    business: { id: row.business_id, name: row.b_name, slug: row.b_slug, timezone: row.b_timezone },
    hall: { id: row.hall_id, name: row.h_name },
    starts_at: toIso(row.starts_at),
    ends_at: toIso(row.ends_at),
    status: row.status,
    payment_status: row.payment_status,
    total_price: row.total_price,
    comment: row.comment,
    can_cancel: canClientCancel(row, row.b_cancel_policy_hours, now),
    cancel_deadline: live ? toIso(cancelDeadline(row.starts_at, row.b_cancel_policy_hours)) : null,
    cancelled_at: toIso(row.cancelled_at),
    refund_due: isRefundDue(row),
    created_at: toIso(row.created_at),
  };
}

function myBookingsQuery(db: DbOrTrx, user: Pick<AuthUser, 'id' | 'phone'>) {
  return db
    .selectFrom('bookings')
    .innerJoin('businesses', 'businesses.id', 'bookings.business_id')
    .innerJoin('halls', (j) =>
      j.onRef('halls.id', '=', 'bookings.hall_id').onRef('halls.business_id', '=', 'bookings.business_id'),
    )
    .selectAll('bookings')
    .select([
      'businesses.name as b_name',
      'businesses.slug as b_slug',
      'businesses.timezone as b_timezone',
      'businesses.cancel_policy_hours as b_cancel_policy_hours',
      'halls.name as h_name',
    ])
    .where(ownedBy(user));
}

export async function listMyBookings(
  db: DbOrTrx,
  user: Pick<AuthUser, 'id' | 'phone'>,
  scope: 'upcoming' | 'past' | 'all',
  now: Date,
): Promise<MyBookingDto[]> {
  let q = myBookingsQuery(db, user);
  if (scope === 'upcoming') q = q.where('bookings.ends_at', '>', now).orderBy('bookings.starts_at', 'asc');
  else if (scope === 'past') q = q.where('bookings.ends_at', '<=', now).orderBy('bookings.starts_at', 'desc');
  else q = q.orderBy('bookings.starts_at', 'desc');
  const rows = await q.orderBy('bookings.id').limit(500).execute();
  return rows.map((r) => toMyBookingDto(r, now));
}

export async function getMyBooking(
  db: DbOrTrx,
  user: Pick<AuthUser, 'id' | 'phone'>,
  id: string,
  now: Date,
): Promise<MyBookingDto> {
  const row = await myBookingsQuery(db, user).where('bookings.id', '=', id).executeTakeFirst();
  if (!row) throw errors.notFound('Бронирование не найдено');
  return toMyBookingDto(row, now);
}

/**
 * Self-service flood guard: a client may hold at most `max` live future bookings per business (the business's
 * admins are not limited). The user row is locked, so parallel requests of one client are counted correctly.
 */
export async function assertClientBookingQuota(
  trx: Trx,
  input: { userId: string; businessId: string; now: Date; max: number },
): Promise<void> {
  await trx.selectFrom('users').select('id').where('id', '=', input.userId).forUpdate().execute();
  const { n } = await trx
    .selectFrom('bookings')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('business_id', '=', input.businessId)
    .where('client_user_id', '=', input.userId)
    .where('status', '<>', 'cancelled')
    .where('ends_at', '>', input.now)
    .executeTakeFirstOrThrow();
  if (n >= input.max) {
    throw errors.unprocessable(
      'BOOKING_LIMIT',
      `Можно иметь не больше ${input.max} активных бронирований в одной студии`,
      { max_active_bookings: input.max },
    );
  }
}
