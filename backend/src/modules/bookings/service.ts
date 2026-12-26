/**
 * Booking write model. Every function runs inside the caller's transaction and writes the outbox event in it,
 * so a booking change and its webhook are committed atomically. Reused by admin, client, series and
 * integration (inbound webhooks / external REST) routes — `source` tells who made the change.
 */
import type {
  BookingSnapshot,
  BookingStatus,
  EventSource,
  PaymentStatus,
  WebhookEventType,
} from '@hb/shared';
import { sql } from 'kysely';
import type { Trx } from '../../db/index';
import type {
  Booking,
  BookingSourceDb,
  BookingUpdate,
  Business,
  CancelledByDb,
  Hall,
  WorkingHoursRow,
} from '../../db/types';
import { errors } from '../../lib/errors';
import { toBookingSnapshot } from '../../lib/mappers';
import { emitEvent } from '../../lib/outbox';
import { findValidPromo, loadPricingData, priceFor, redeemPromo, toPricingPromo } from './pricing';
import { assertSlot, loadHall } from './validation';

type BusinessRef = Pick<Business, 'id' | 'timezone'>;

export interface CreateBookingInput {
  business: BusinessRef;
  hallId: string;
  start: Date;
  end: Date;
  clientName: string;
  clientPhone: string;
  /** Explicit owner (client flow). When undefined, a registered user with clientPhone is linked automatically. */
  clientUserId?: string | null;
  comment?: string | null;
  promoCode?: string | null;
  status?: Exclude<BookingStatus, 'cancelled'>;
  paymentStatus?: PaymentStatus;
  source: BookingSourceDb;
  createdBy?: string | null;
  seriesId?: string | null;
  externalRef?: string | null;
  now: Date;
  /** Pre-loaded hall (series creation validates many occurrences of one hall). */
  preloaded?: { hall: Hall; hours: WorkingHoursRow[] };
}

/** Validates, prices (server-side), inserts and emits booking.created. Overlap → 23P01 → 409 SLOT_TAKEN. */
export async function createBooking(trx: Trx, input: CreateBookingInput): Promise<Booking> {
  const { business, start, end, now } = input;
  const { hall, hours } = input.preloaded ?? (await loadHall(trx, business.id, input.hallId));
  await lockHalls(trx, [hall.id]);
  assertSlot({ timezone: business.timezone, hall, hours, start, end, now });

  const pricing = await loadPricingData(trx, business.id);
  const promo = input.promoCode ? await findValidPromo(trx, business.id, input.promoCode, now) : null;
  const breakdown = priceFor(business.timezone, hall, start, end, pricing, promo && toPricingPromo(promo));
  if (promo) await redeemPromo(trx, promo);

  const clientUserId =
    input.clientUserId !== undefined
      ? input.clientUserId
      : ((
          await trx.selectFrom('users').select('id').where('phone', '=', input.clientPhone).executeTakeFirst()
        )?.id ?? null);

  const row = await trx
    .insertInto('bookings')
    .values({
      business_id: business.id,
      hall_id: hall.id,
      client_user_id: clientUserId,
      client_name: input.clientName,
      client_phone: input.clientPhone,
      starts_at: start,
      ends_at: end,
      status: input.status ?? 'confirmed',
      payment_status: input.paymentStatus ?? 'unpaid',
      total_price: breakdown.total,
      price_breakdown: breakdown,
      promo_code_id: promo?.id ?? null,
      source: input.source,
      external_ref: input.externalRef ?? null,
      series_id: input.seriesId ?? null,
      comment: input.comment ?? null,
      created_by: input.createdBy ?? null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await emitEvent(trx, business.id, 'booking.created', { booking: toBookingSnapshot(row) }, input.source);
  return row;
}

/**
 * Serializes writes that can occupy time in a hall (transaction-scoped advisory lock per hall, sorted to avoid
 * lock-order cycles). Without it, two transactions inserting overlapping rows both wait on each other inside the
 * exclusion-constraint check and Postgres resolves that only by its deadlock detector (seconds, 40P01). With it,
 * the second writer waits briefly, then sees the committed row and fails fast with 23P01 → 409 SLOT_TAKEN.
 * The exclusion constraint stays the actual guarantee; this lock only makes conflicts cheap and deterministic.
 */
export async function lockHalls(trx: Trx, hallIds: readonly string[]): Promise<void> {
  for (const id of [...new Set(hallIds)].sort()) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${id}::text, 0))`.execute(trx);
  }
}

/**
 * Locks the booking for the rest of the transaction; unknown / foreign → 404.
 * Changes that keep the booking live (edit, move, status, payment) pass the halls it may occupy: those hall locks
 * are taken BEFORE the row lock — the same order as createBooking — so the two paths cannot deadlock.
 */
export async function lockBooking(
  trx: Trx,
  businessId: string,
  bookingId: string,
  opts: { hallLock?: boolean; targetHallId?: string } = {},
): Promise<Booking> {
  if (opts.hallLock) {
    // A concurrent move can change the hall between the unlocked read and the locks. That is not a conflict for
    // this caller (it may not even pass a version), so the locks are taken inside a savepoint and, if the booking
    // has left the locked halls, released (ROLLBACK TO SAVEPOINT frees advisory and row locks taken after it) and
    // taken again for the new hall — never acquiring a hall lock while holding the row lock.
    for (let attempt = 0; ; attempt += 1) {
      const current = await trx
        .selectFrom('bookings')
        .select('hall_id')
        .where('id', '=', bookingId)
        .where('business_id', '=', businessId)
        .executeTakeFirst();
      if (!current) throw errors.notFound('Бронирование не найдено');
      const halls = [current.hall_id, opts.targetHallId ?? current.hall_id];
      await sql`savepoint hb_lock_booking`.execute(trx);
      await lockHalls(trx, halls);
      const row = await lockBooking(trx, businessId, bookingId);
      if (halls.includes(row.hall_id)) {
        await sql`release savepoint hb_lock_booking`.execute(trx);
        return row;
      }
      await sql`rollback to savepoint hb_lock_booking`.execute(trx);
      await sql`release savepoint hb_lock_booking`.execute(trx);
      if (attempt >= 5) throw errors.versionConflict(row.version);
    }
  }
  const row = await trx
    .selectFrom('bookings')
    .selectAll()
    .where('id', '=', bookingId)
    .where('business_id', '=', businessId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw errors.notFound('Бронирование не найдено');
  return row;
}

export function assertVersion(row: Booking, expected: number | null | undefined): void {
  if (expected != null && expected !== row.version) throw errors.versionConflict(row.version);
}

function assertNotCancelled(row: Booking): void {
  if (row.status === 'cancelled')
    throw errors.conflict('INVALID_TRANSITION', 'Бронирование уже отменено', { status: row.status });
}

const IGNORED_DIFF_KEYS = new Set<keyof BookingSnapshot>(['version', 'updated_at']);

/** Previous values of the snapshot fields that changed (for booking.updated payloads). */
export function snapshotDiff(before: Booking, after: Booking): Partial<BookingSnapshot> {
  const a = toBookingSnapshot(before);
  const b = toBookingSnapshot(after);
  const previous: Record<string, unknown> = {};
  for (const key of Object.keys(a) as (keyof BookingSnapshot)[]) {
    if (IGNORED_DIFF_KEYS.has(key)) continue;
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) previous[key] = a[key];
  }
  return previous as Partial<BookingSnapshot>;
}

/** Writes the change with version+1 and emits the event. No-op (no write, no event) when nothing changes. */
async function applyChange(
  trx: Trx,
  before: Booking,
  set: BookingUpdate,
  type: WebhookEventType,
  source: EventSource,
): Promise<Booking> {
  const candidate = { ...before, ...set } as Booking;
  if (Object.keys(snapshotDiff(before, candidate)).length === 0) return before;
  const after = await trx
    .updateTable('bookings')
    .set({ ...set, version: before.version + 1 })
    .where('id', '=', before.id)
    .where('business_id', '=', before.business_id)
    .returningAll()
    .executeTakeFirstOrThrow();
  const previous = snapshotDiff(before, after);
  await emitEvent(trx, before.business_id, type, { booking: toBookingSnapshot(after), previous }, source);
  return after;
}

export interface UpdateBookingInput {
  business: BusinessRef;
  bookingId: string;
  expectedVersion: number | null | undefined;
  patch: {
    hall_id?: string;
    starts_at?: Date;
    ends_at?: Date;
    client_name?: string;
    client_phone?: string;
    comment?: string | null;
    status?: Exclude<BookingStatus, 'cancelled'>;
  };
  source: EventSource;
  now: Date;
}

/**
 * Move (hall / time) and/or edit. Giving only starts_at keeps the duration. A move re-validates the slot and
 * re-prices it (the booking's promo is kept as already redeemed).
 */
export async function updateBooking(trx: Trx, input: UpdateBookingInput): Promise<Booking> {
  const { business, patch, now } = input;
  const before = await lockBooking(trx, business.id, input.bookingId, {
    hallLock: true,
    targetHallId: patch.hall_id,
  });
  assertVersion(before, input.expectedVersion);
  assertNotCancelled(before);

  const set: BookingUpdate = {};
  const hallId = patch.hall_id ?? before.hall_id;
  let start = patch.starts_at ?? before.starts_at;
  let end = patch.ends_at ?? before.ends_at;
  if (patch.starts_at && !patch.ends_at) {
    end = new Date(patch.starts_at.getTime() + (before.ends_at.getTime() - before.starts_at.getTime()));
  }
  if (!patch.starts_at && patch.ends_at) start = before.starts_at;

  const moved =
    hallId !== before.hall_id ||
    start.getTime() !== before.starts_at.getTime() ||
    end.getTime() !== before.ends_at.getTime();
  if (moved) {
    const { hall, hours } = await loadHall(trx, business.id, hallId);
    assertSlot({ timezone: business.timezone, hall, hours, start, end, now });
    const pricing = await loadPricingData(trx, business.id);
    const promo = before.promo_code_id
      ? await trx
          .selectFrom('promo_codes')
          .selectAll()
          .where('id', '=', before.promo_code_id)
          .where('business_id', '=', business.id)
          .executeTakeFirst()
      : undefined;
    const breakdown = priceFor(
      business.timezone,
      hall,
      start,
      end,
      pricing,
      promo ? toPricingPromo(promo) : null,
    );
    Object.assign(set, {
      hall_id: hall.id,
      starts_at: start,
      ends_at: end,
      total_price: breakdown.total,
      price_breakdown: breakdown,
    });
  }
  if (patch.client_name !== undefined) set.client_name = patch.client_name;
  if (patch.client_phone !== undefined) set.client_phone = patch.client_phone;
  if (patch.comment !== undefined) set.comment = patch.comment;
  if (patch.status !== undefined) set.status = patch.status;
  return applyChange(trx, before, set, 'booking.updated', input.source);
}

export interface CancelBookingInput {
  business: BusinessRef;
  bookingId: string;
  expectedVersion?: number | null;
  reason?: string | null;
  cancelledBy: CancelledByDb;
  source: EventSource;
  now: Date;
  /** Pre-locked row (callers that already checked ownership / policy). */
  locked?: Booking;
}

/** Cancels and frees the slot (the exclusion constraint ignores cancelled rows). Already cancelled → 409. */
export async function cancelBooking(trx: Trx, input: CancelBookingInput): Promise<Booking> {
  const before = input.locked ?? (await lockBooking(trx, input.business.id, input.bookingId));
  assertVersion(before, input.expectedVersion);
  assertNotCancelled(before);
  return applyChange(
    trx,
    before,
    {
      status: 'cancelled',
      cancelled_at: input.now,
      cancel_reason: input.reason ?? null,
      cancelled_by: input.cancelledBy,
    },
    'booking.cancelled',
    input.source,
  );
}

export interface PaymentStatusInput {
  business: BusinessRef;
  bookingId: string;
  expectedVersion?: number | null;
  paymentStatus: PaymentStatus;
  source: EventSource;
}

/** Allowed on any booking (e.g. refund after cancellation). Same value → no-op. */
export async function setPaymentStatus(trx: Trx, input: PaymentStatusInput): Promise<Booking> {
  const before = await lockBooking(trx, input.business.id, input.bookingId, { hallLock: true });
  assertVersion(before, input.expectedVersion);
  return applyChange(trx, before, { payment_status: input.paymentStatus }, 'booking.updated', input.source);
}

export interface ChangeStatusInput {
  business: BusinessRef;
  bookingId: string;
  expectedVersion?: number | null;
  status: BookingStatus;
  reason?: string | null;
  cancelledBy?: CancelledByDb;
  source: EventSource;
  now: Date;
}

/**
 * Status transition for integrations (inbound "booking.status_changed"): pending ⇄ confirmed, any live → cancelled.
 * Cancelled is terminal → 409 INVALID_TRANSITION. Same status → no-op.
 */
export async function changeBookingStatus(trx: Trx, input: ChangeStatusInput): Promise<Booking> {
  const before = await lockBooking(trx, input.business.id, input.bookingId, {
    hallLock: input.status !== 'cancelled',
  });
  assertVersion(before, input.expectedVersion);
  assertNotCancelled(before);
  if (input.status === 'cancelled') {
    return cancelBooking(trx, {
      business: input.business,
      bookingId: before.id,
      reason: input.reason ?? null,
      cancelledBy: input.cancelledBy ?? 'system',
      source: input.source,
      now: input.now,
      locked: before,
    });
  }
  return applyChange(trx, before, { status: input.status }, 'booking.updated', input.source);
}
