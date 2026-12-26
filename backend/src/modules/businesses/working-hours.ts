import { hmToMinutes, pgTimeToHm, type WorkingHoursInterval } from '@hb/shared';
import type { DbOrTrx } from '../../db/index';
import { errors } from '../../lib/errors';

const WEEKDAY_RU = ['', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];

export function sortIntervals<T extends WorkingHoursInterval>(intervals: readonly T[]): T[] {
  return [...intervals].sort(
    (a, b) => a.weekday - b.weekday || hmToMinutes(a.opens_at) - hmToMinutes(b.opens_at),
  );
}

/**
 * Throws 400 VALIDATION_ERROR when intervals of one weekday overlap (touching is fine: 09–12 + 12–15).
 * The DB exclusion constraint guards the same rule; this gives a precise, human-readable error first.
 */
export function assertNoOverlaps(intervals: readonly WorkingHoursInterval[]): void {
  const sorted = sortIntervals(intervals);
  const conflicts: { weekday: number; a: string; b: string }[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    if (prev.weekday === cur.weekday && hmToMinutes(cur.opens_at) < hmToMinutes(prev.closes_at)) {
      conflicts.push({
        weekday: cur.weekday,
        a: `${prev.opens_at}–${prev.closes_at}`,
        b: `${cur.opens_at}–${cur.closes_at}`,
      });
    }
  }
  if (conflicts.length > 0) {
    const first = conflicts[0]!;
    throw errors.validation(
      `Интервалы рабочего времени пересекаются (${WEEKDAY_RU[first.weekday]}: ${first.a} и ${first.b})`,
      { overlaps: conflicts },
    );
  }
}

/** Replaces all working hours of a hall (caller has verified the hall belongs to the business). */
export async function replaceWorkingHours(
  db: DbOrTrx,
  hallId: string,
  intervals: readonly WorkingHoursInterval[],
): Promise<WorkingHoursInterval[]> {
  assertNoOverlaps(intervals);
  await db.deleteFrom('hall_working_hours').where('hall_id', '=', hallId).execute();
  if (intervals.length > 0) {
    await db
      .insertInto('hall_working_hours')
      .values(
        intervals.map((i) => ({
          hall_id: hallId,
          weekday: i.weekday,
          opens_at: i.opens_at,
          closes_at: i.closes_at,
        })),
      )
      .execute();
  }
  return sortIntervals(
    intervals.map(({ weekday, opens_at, closes_at }) => ({ weekday, opens_at, closes_at })),
  );
}

/** Working hours of several halls, grouped by hall id, each list sorted by weekday then opening time. */
export async function loadWorkingHours(
  db: DbOrTrx,
  hallIds: readonly string[],
): Promise<Map<string, WorkingHoursInterval[]>> {
  const map = new Map<string, WorkingHoursInterval[]>(hallIds.map((id) => [id, []]));
  if (hallIds.length === 0) return map;
  const rows = await db
    .selectFrom('hall_working_hours')
    .select(['hall_id', 'weekday', 'opens_at', 'closes_at'])
    .where('hall_id', 'in', hallIds)
    .orderBy('hall_id')
    .orderBy('weekday')
    .orderBy('opens_at')
    .execute();
  for (const r of rows) {
    map.get(r.hall_id)?.push({
      weekday: r.weekday,
      opens_at: pgTimeToHm(r.opens_at),
      closes_at: pgTimeToHm(r.closes_at),
    });
  }
  return map;
}
