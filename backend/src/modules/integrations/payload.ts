import type { WebhookEventType, WebhookPayload } from '@hb/shared';
import type { BookingEventData } from '../bookings/events';
import { toIso } from '../../lib/mappers';

/** Minimal outbox row shape needed to build the outbound body. */
export interface OutboxEventLike {
  id: string;
  business_id: string;
  type: WebhookEventType;
  source: WebhookPayload['source'];
  payload: unknown;
  created_at: Date;
}

/**
 * Body POSTed to integration endpoints. Deterministic for a given event, so every retry carries
 * byte-identical JSON (only the timestamp/signature headers change).
 */
export function buildWebhookPayload(event: OutboxEventLike): WebhookPayload {
  const data = event.payload as BookingEventData;
  return {
    id: event.id,
    type: event.type,
    occurred_at: toIso(event.created_at),
    business_id: event.business_id,
    source: event.source,
    data: {
      booking: data.booking,
      ...(data.previous !== undefined && { previous: data.previous }),
    },
  };
}
