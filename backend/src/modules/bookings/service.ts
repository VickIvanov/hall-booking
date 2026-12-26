/**
 * Booking write model. Every function runs inside the caller's transaction and writes the outbox event in it,
 * so a booking change and its webhook are committed atomically. Reused by admin, client, series and
 * integration (inbound webhooks / external REST) routes — `source` tells who made the change.
 */
import type {
  BookingSnapshot,
  PricingPromo,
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
import { toBookingSnapshot } from './mappers';
import { emitEvent } from './events';
import { findValidPromo, loadPricingData, priceFor, redeemPromo, toPricingPromo } from '../pricing/engine';
import { assertSlot, loadHallWithHours } from './validation';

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
  /** Pre-loaded hall, read under lockHalls (series creation validates many occurrences of one hall). */
  preloaded?: { hall: Hall; hours: WorkingHoursRow[] };
}

/** Validates, prices (server-side), inserts and emits booking.created. Overlap → 23P01 → 409 SLOT_TAKEN. */
export async function createBooking(trx: Trx, input: CreateBookingInput): Promise<Booking> {
  const { business, start, end, now } = input;
  // Lock BEFORE reading the hall and its hours: hall / working-hours changes take the same lock, so a booking is
  // always validated against settings that cannot change until it commits (and their affected_bookings report
  // sees it). A preloaded hall must have been read under this lock too (series).
  await lockHalls(trx, [input.preloaded?.hall.id ?? input.hallId]);
  const { hall, hours } = input.preloaded ?? (await loadHallWithHours(trx, business.id, input.hallId));
  assertSlot({ timezone: business.timezone, hall, hours, start, end, now });

  const pricing = await loadPricingData(trx, business.id);
  const promo = input.promoCode ? await findValidPromo(trx, business.id, input.promoCode, now) : null;
  const breakdown = priceFor(business.timezone, hall, start, end, pricing, promo && toPricingPromo(promo));
  if (promo) await redeemPromo(trx, promo);

  const clientUserId =
    input.clientUserId !== undefined ? input.clientUserId : await userIdByPhone(trx, input.clientPhone);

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

/** Registered user with this phone (owner of bookings made for it), or null. */
async function userIdByPhone(trx: Trx, phone: string): Promise<string | null> {
  const row = await trx.selectFrom('users').select('id').where('phone', '=', phone).executeTakeFirst();
  return row?.id ?? null;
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

/** Gives a promo code use back when its booking is cancelled (a cancelled booking must not burn a single-use code). */
async function releasePromo(trx: Trx, booking: Booking): Promise<void> {
  if (!booking.promo_code_id) return;
  await trx
    .updateTable('promo_codes')
    .set((eb) => ({ used_count: sql<number>`greatest(${eb.ref('used_count')} - 1, 0)` }))
    .where('id', '=', booking.promo_code_id)
    .where('business_id', '=', booking.business_id)
    .execute();
}

/**
 * Writes the whole change with version+1 and emits exactly ONE event for it: booking.cancelled when this change
 * cancels the booking, booking.updated (with the previous values of every changed field) otherwise.
 * No-op (no write, no event) when nothing changes.
 */
async function applyChange(
  trx: Trx,
  before: Booking,
  set: BookingUpdate,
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
  const cancelled = before.status !== 'cancelled' && after.status === 'cancelled';
  if (cancelled) await releasePromo(trx, before);
  const type: WebhookEventType = cancelled ? 'booking.cancelled' : 'booking.updated';
  const previous = snapshotDiff(before, after);
  await emitEvent(trx, before.business_id, type, { booking: toBookingSnapshot(after), previous }, source);
  return after;
}

export interface CancelIntent {
  reason?: string | null;
  cancelledBy: CancelledByDb;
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
    payment_status?: PaymentStatus;
    external_ref?: string | null;
    /** Cancel as part of the same change (PATCH describing the desired state). Already cancelled → no-op. */
    cancel?: CancelIntent;
  };
  source: EventSource;
  now: Date;
}

/**
 * Move (hall / time), edit, status, payment status, external_ref and/or cancel — applied as ONE change: one version
 * bump and one outbox event, so consumers never see intermediate states. Giving only starts_at keeps the duration.
 * A move re-validates the slot and re-prices it (the booking's promo is kept as already redeemed).
 * Edits of a cancelled booking → 409 INVALID_TRANSITION; payment status and external_ref stay editable (refunds,
 * CRM linking).
 */
export async function updateBooking(trx: Trx, input: UpdateBookingInput): Promise<Booking> {
  return (await updateBookingDetailed(trx, input)).after;
}

/** updateBooking that also returns the locked state before the change (e.g. to report a price change). */
export async function updateBookingDetailed(
  trx: Trx,
  input: UpdateBookingInput,
): Promise<{ before: Booking; after: Booking }> {
  const { business, patch, now } = input;
  const before = await lockBooking(trx, business.id, input.bookingId, {
    hallLock: true,
    targetHallId: patch.hall_id,
  });
  assertVersion(before, input.expectedVersion);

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
  const edits =
    moved ||
    (patch.client_name !== undefined && patch.client_name !== before.client_name) ||
    (patch.client_phone !== undefined && patch.client_phone !== before.client_phone) ||
    (patch.comment !== undefined && patch.comment !== before.comment) ||
    (patch.status !== undefined && patch.status !== before.status);
  if (edits) assertNotCancelled(before);

  if (moved) {
    const { hall, hours } = await loadHallWithHours(trx, business.id, hallId);
    assertSlot({
      timezone: business.timezone,
      hall,
      hours,
      start,
      end,
      now,
      current: { start: before.starts_at, end: before.ends_at, hallId: before.hall_id },
    });
    const pricing = await loadPricingData(trx, business.id);
    const breakdown = priceFor(business.timezone, hall, start, end, pricing, redeemedPromoTerms(before));
    Object.assign(set, {
      hall_id: hall.id,
      starts_at: start,
      ends_at: end,
      total_price: breakdown.total,
      price_breakdown: breakdown,
    });
  }
  if (patch.client_name !== undefined) set.client_name = patch.client_name;
  if (patch.client_phone !== undefined && patch.client_phone !== before.client_phone) {
    // The booking belongs to whoever has the phone now: re-link it (or unlink → the phone-based ownership rule
    // applies once that person registers), so the previous client can no longer see or cancel it.
    set.client_phone = patch.client_phone;
    set.client_user_id = await userIdByPhone(trx, patch.client_phone);
  }
  if (patch.comment !== undefined) set.comment = patch.comment;
  if (patch.status !== undefined) set.status = patch.status;
  if (patch.payment_status !== undefined) set.payment_status = patch.payment_status;
  if (patch.external_ref !== undefined) set.external_ref = patch.external_ref;
  if (patch.cancel && before.status !== 'cancelled') {
    Object.assign(set, cancellation(patch.cancel, now));
  }
  return { before, after: await applyChange(trx, before, set, input.source) };
}

/**
 * Terms of the promo the booking redeemed, frozen at booking time in its price breakdown: a move re-prices the time
 * with today's tariffs but keeps the discount the client was granted, even if the promo was edited or deleted since.
 */
export function redeemedPromoTerms(booking: Pick<Booking, 'price_breakdown'>): PricingPromo | null {
  const p = booking.price_breakdown.promo;
  if (!p) return null;
  return {
    id: p.id,
    code: p.code,
    percent: p.percent,
    // A fixed-amount promo keeps its face value (capped by the new price inside the engine) — not the amount applied
    // to the old price, which a cheaper original slot may have capped. Older breakdowns have only the applied amount.
    amount: p.percent == null ? (p.face_amount ?? p.amount) : null,
  };
}

function cancellation(intent: CancelIntent, now: Date): BookingUpdate {
  return {
    status: 'cancelled',
    cancelled_at: now,
    cancel_reason: intent.reason ?? null,
    cancelled_by: intent.cancelledBy,
  };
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
    cancellation({ reason: input.reason, cancelledBy: input.cancelledBy }, input.now),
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
  return applyChange(trx, before, { payment_status: input.paymentStatus }, input.source);
}
