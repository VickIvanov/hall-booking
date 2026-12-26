import type { BookingSnapshot, EventSource, WebhookEventType } from '@hb/shared';
import type { Trx } from '../../db/index';

/** Stored in outbox_events.payload; the worker wraps it into WebhookPayload { id, type, occurred_at, business_id, source, data }. */
export interface BookingEventData {
  booking: BookingSnapshot;
  /** booking.updated: previous values of changed fields only. */
  previous?: Partial<BookingSnapshot>;
}

/**
 * Transactional outbox: call inside the SAME transaction as the booking change (type forces a Transaction).
 * source: who made the change — 'admin' | 'client' | 'external' (inbound/external API) | 'system'.
 * Returns the event id (also the X-Webhook-Id consumers dedupe on).
 */
export async function emitEvent(
  trx: Trx,
  businessId: string,
  type: WebhookEventType,
  payload: BookingEventData,
  source: EventSource,
): Promise<string> {
  const row = await trx
    .insertInto('outbox_events')
    .values({
      business_id: businessId,
      aggregate_id: payload.booking.id,
      type,
      payload: JSON.stringify(payload),
      source,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}
