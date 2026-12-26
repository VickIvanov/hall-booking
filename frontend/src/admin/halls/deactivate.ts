/** Deactivating a hall: count of its upcoming bookings and the warning text shown before saving. */
import { apiPaths, type BookingListResponse } from '@hb/shared';
import { api } from '../../api/client';
import { plural } from '../../client/text';

/** How far ahead upcoming bookings are counted before deactivating (the list API allows up to 93 days). */
const UPCOMING_DAYS = 90;

/** Upcoming (not cancelled, not yet finished) bookings of a hall within the next UPCOMING_DAYS days. */
export async function countUpcomingBookings(bid: string, hallId: string): Promise<number> {
  const now = new Date();
  const to = new Date(now.getTime() + UPCOMING_DAYS * 24 * 3_600_000);
  const res = await api.get<BookingListResponse>(apiPaths.bookings(bid), {
    from: now.toISOString(),
    to: to.toISOString(),
    hall_id: hallId,
  });
  return res.items.filter((b) => b.status !== 'cancelled' && Date.parse(b.ends_at) > now.getTime()).length;
}

export function deactivateWarning(count: number | null): string {
  if (count === null)
    return 'Не удалось проверить предстоящие бронирования зала. Существующие бронирования сохранятся, но клиенты перестанут видеть зал.';
  const verb = plural(count, [
    'предстоящее бронирование',
    'предстоящих бронирования',
    'предстоящих бронирований',
  ]);
  const kept = plural(count, ['оно сохранится', 'они сохранятся', 'они сохранятся']);
  return `В зале ${count} ${verb} (на ${UPCOMING_DAYS} дней вперёд) — ${kept} и останутся в календаре, но клиенты перестанут видеть зал, а новые бронирования станут недоступны.`;
}
