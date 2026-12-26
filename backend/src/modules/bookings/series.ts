/**
 * Regular bookings: N weekly occurrences at the same LOCAL wall-clock time (DST-safe via luxon).
 * Each occurrence is inserted under a savepoint so one conflict does not abort the others;
 * all_or_nothing turns any conflict into a 409 with the full report and rolls everything back.
 */
import { sql } from 'kysely';
import { DateTime } from 'luxon';
import type { CreateSeriesResponse, SeriesConflict, SeriesDto } from '@hb/shared';
import type { DbOrTrx, Trx } from '../../db/index';
import type { Booking, Business } from '../../db/types';
import { AppError, errors } from '../../lib/errors';
import { toIso } from '../../lib/mappers';
import { toBookingDto } from './mappers';
import { mapPgError } from '../../lib/pg-errors';
import { addMinutes } from './local-time';
import { cancelBooking, createBooking, lockHalls } from './service';
import { loadHallWithHours, slotViolation } from './validation';

export interface CreateSeriesInput {
  business: Pick<Business, 'id' | 'timezone'>;
  hallId: string;
  firstStartsAt: Date;
  durationMin: number;
  count: number;
  intervalWeeks: number;
  clientName: string;
  clientPhone: string;
  comment: string | null;
  allOrNothing: boolean;
  createdBy: string | null;
  now: Date;
}

export function seriesOccurrences(
  timezone: string,
  firstStartsAt: Date,
  durationMin: number,
  count: number,
  intervalWeeks: number,
): { start: Date; end: Date }[] {
  const first = DateTime.fromJSDate(firstStartsAt, { zone: timezone });
  return Array.from({ length: count }, (_, i) => {
    const start = first.plus({ weeks: i * intervalWeeks }).toJSDate();
    return { start, end: addMinutes(start, durationMin) };
  });
}

const conflictOf = (o: { start: Date; end: Date }, err: AppError): SeriesConflict => ({
  starts_at: toIso(o.start),
  ends_at: toIso(o.end),
  code: err.code,
  message: err.message,
});

export async function createSeries(trx: Trx, input: CreateSeriesInput): Promise<CreateSeriesResponse> {
  const { business, now } = input;
  // Held at the top level so it survives the per-occurrence savepoint rollbacks; taken before the hall and its
  // hours are read, so hall settings cannot change under the series (hall routes take the same lock).
  await lockHalls(trx, [input.hallId]);
  const preloaded = await loadHallWithHours(trx, business.id, input.hallId);
  const occurrences = seriesOccurrences(
    business.timezone,
    input.firstStartsAt,
    input.durationMin,
    input.count,
    input.intervalWeeks,
  );

  // Rules that are the same for every occurrence fail the whole request (hall inactive, bad duration).
  const firstViolation = slotViolation({
    timezone: business.timezone,
    ...preloaded,
    start: occurrences[0]!.start,
    end: occurrences[0]!.end,
    now,
  });
  if (
    firstViolation &&
    (firstViolation.code === 'HALL_INACTIVE' || firstViolation.code === 'INVALID_DURATION')
  )
    throw firstViolation;

  const series = await trx
    .insertInto('booking_series')
    .values({
      business_id: business.id,
      hall_id: preloaded.hall.id,
      client_name: input.clientName,
      client_phone: input.clientPhone,
      rule: {
        first_starts_at: toIso(input.firstStartsAt),
        duration_min: input.durationMin,
        count: input.count,
        interval_weeks: input.intervalWeeks,
      },
      comment: input.comment,
      created_by: input.createdBy,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  const created: Booking[] = [];
  const conflicts: SeriesConflict[] = [];
  for (const [i, o] of occurrences.entries()) {
    const violation = slotViolation({
      timezone: business.timezone,
      ...preloaded,
      start: o.start,
      end: o.end,
      now,
    });
    if (violation) {
      conflicts.push(conflictOf(o, violation));
      continue;
    }
    const savepoint = sql.raw(`series_occ_${i}`);
    await sql`savepoint ${savepoint}`.execute(trx);
    try {
      created.push(
        await createBooking(trx, {
          business,
          hallId: preloaded.hall.id,
          start: o.start,
          end: o.end,
          clientName: input.clientName,
          clientPhone: input.clientPhone,
          comment: input.comment,
          source: 'admin',
          createdBy: input.createdBy,
          seriesId: series.id,
          now,
          preloaded,
        }),
      );
      await sql`release savepoint ${savepoint}`.execute(trx);
    } catch (err) {
      await sql`rollback to savepoint ${savepoint}`.execute(trx);
      const mapped = err instanceof AppError ? err : mapPgError(err);
      if (!mapped || mapped.statusCode >= 500) throw err;
      conflicts.push(conflictOf(o, mapped));
    }
  }

  if (conflicts.length > 0 && input.allOrNothing) {
    const code = conflicts.every((c) => c.code === 'SLOT_TAKEN') ? 'SLOT_TAKEN' : 'CONFLICT';
    throw errors.conflict(code, 'Часть повторений серии недоступна — ничего не создано', {
      series_id: null,
      created: [],
      conflicts,
    } satisfies CreateSeriesResponse);
  }
  if (created.length === 0) {
    await trx.deleteFrom('booking_series').where('id', '=', series.id).execute();
    return { series_id: null, created: [], conflicts };
  }
  // The client becomes the series owner when they are a registered user (bookings are linked the same way).
  const clientUserId = created[0]!.client_user_id;
  if (clientUserId) {
    await trx
      .updateTable('booking_series')
      .set({ client_user_id: clientUserId })
      .where('id', '=', series.id)
      .execute();
  }
  return { series_id: series.id, created: created.map(toBookingDto), conflicts };
}

/** The series with all its bookings (incl. cancelled), or 404. */
export async function getSeries(
  db: DbOrTrx,
  business: Pick<Business, 'id'>,
  seriesId: string,
): Promise<SeriesDto> {
  const series = await db
    .selectFrom('booking_series')
    .selectAll()
    .where('id', '=', seriesId)
    .where('business_id', '=', business.id)
    .executeTakeFirst();
  if (!series) throw errors.notFound('Серия не найдена');
  const bookings = await db
    .selectFrom('bookings')
    .selectAll()
    .where('series_id', '=', series.id)
    .where('business_id', '=', business.id)
    .orderBy('starts_at')
    .execute();
  return {
    id: series.id,
    hall_id: series.hall_id,
    client_name: series.client_name,
    client_phone: series.client_phone,
    rule: series.rule,
    comment: series.comment,
    created_at: toIso(series.created_at),
    bookings: bookings.map(toBookingDto),
  };
}

/** Cancels the live future occurrences of a series (past and running ones stay as history). */
export async function cancelSeries(
  trx: Trx,
  input: { business: Pick<Business, 'id' | 'timezone'>; seriesId: string; reason: string | null; now: Date },
): Promise<Booking[]> {
  const { business, now } = input;
  const series = await trx
    .selectFrom('booking_series')
    .select('id')
    .where('id', '=', input.seriesId)
    .where('business_id', '=', business.id)
    .executeTakeFirst();
  if (!series) throw errors.notFound('Серия не найдена');
  const future = await trx
    .selectFrom('bookings')
    .select('id')
    .where('series_id', '=', series.id)
    .where('business_id', '=', business.id)
    .where('status', '<>', 'cancelled')
    .where('starts_at', '>', now)
    .orderBy('starts_at')
    .execute();
  const out: Booking[] = [];
  for (const { id } of future) {
    out.push(
      await cancelBooking(trx, {
        business,
        bookingId: id,
        reason: input.reason,
        cancelledBy: 'admin',
        source: 'admin',
        now,
      }),
    );
  }
  return out;
}
