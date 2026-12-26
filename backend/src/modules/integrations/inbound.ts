/**
 * Inbound events from an external system: POST /integrations/inbound/:endpointId.
 *
 *  1. HMAC over the exact raw body with the endpoint secret (same scheme as outbound); stale timestamp (>5 min),
 *     bad signature or unknown endpoint → 401 INVALID_SIGNATURE (unknown endpoints are not revealed).
 *  2. Dedupe: the inbound_events row (UNIQUE endpoint_id+event_id) is inserted first in the same transaction as the
 *     effect. A concurrent duplicate blocks on the unique index until the first commits, then replays the stored
 *     result — so every event has exactly one effect, and all repeats get the same status + body. Each repeat bumps
 *     the row's duplicate_count (the admin log marks the event as a duplicate).
 *  3. Business outcomes are stored too: unknown booking → 404, invalid transition / fully stale event → 409
 *     (replayed on repeat), with the booking they were about. occurred_at more than 5 min ahead → 400, not stored.
 *     Unexpected errors roll everything back (nothing stored) so the sender's retry is processed normally.
 */
import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  InboundEventBody,
  InboundEventParams,
  InboundResultDto,
  type ErrorResponse,
  type InboundResultDto as InboundResult,
} from '@hb/shared';
import { SIGNATURE_TOLERANCE_SEC, verifySignature, WEBHOOK_HEADERS } from '@hb/shared/webhook-signature';
import { sql } from 'kysely';
import { type z } from 'zod';
import type { Trx } from '../../db/index';
import type { Booking } from '../../db/types';
import { AppError, errors } from '../../lib/errors';
import { zodValidationError } from '../../lib/error-handler';
import { registerRawJsonParser } from '../../lib/raw-body';
import { withTx } from '../../lib/tx';
import { lockBooking, updateBooking } from '../bookings/service';

type ParsedEvent = z.output<typeof InboundEventBody>;

const firstHeader = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** HTTP status used for the placeholder row while the event is being processed inside the transaction. */
const PROCESSING = 102;

async function findTarget(trx: Trx, businessId: string, ev: ParsedEvent): Promise<Booking> {
  let q = trx.selectFrom('bookings').where('business_id', '=', businessId);
  q = ev.booking_id ? q.where('id', '=', ev.booking_id) : q.where('external_ref', '=', ev.external_ref ?? '');
  const found = await q.select('id').executeTakeFirst();
  if (!found) throw errors.notFound('Бронирование не найдено');
  // Hall lock before the row lock — the order every booking write uses (see lockBooking), so a concurrent move
  // of the same booking cannot deadlock with this event.
  return lockBooking(trx, businessId, found.id, { hallLock: true });
}

type InboundField = 'status' | 'payment_status';

/**
 * Per-field watermarks: the latest occurred_at among events of THIS endpoint already accepted (200) for the booking
 * that set the field. Events of the external system can arrive out of order (retries, parallel delivery); a field
 * an older event sets must not overwrite what a newer event already reported — but the fields the newer events did
 * not touch are still applied (a payment-only update never hides an earlier cancellation). Scoped to the endpoint:
 * another system's clock and events say nothing about this one's ordering.
 */
async function fieldWatermarks(
  trx: Trx,
  endpointId: string,
  bookingId: string,
): Promise<Record<InboundField, Date | null>> {
  const row = await trx
    .selectFrom('inbound_events')
    .select([
      sql<Date | null>`max((payload->>'occurred_at')::timestamptz) filter (where payload->>'type' = 'booking.cancelled' or payload ? 'status')`.as(
        'status',
      ),
      sql<Date | null>`max((payload->>'occurred_at')::timestamptz) filter (where payload ? 'payment_status')`.as(
        'payment_status',
      ),
    ])
    .where('endpoint_id', '=', endpointId)
    .where('booking_id', '=', bookingId)
    .where('result_status', '=', 200)
    .executeTakeFirst();
  return { status: row?.status ?? null, payment_status: row?.payment_status ?? null };
}

/** Applies the event as ONE booking change (one version bump, one outbound event); returns the 200 body. */
async function applyInbound(
  trx: Trx,
  endpoint: { id: string; business_id: string },
  ev: ParsedEvent,
  now: Date,
  /** Filled as soon as the target is known, so rejected (409/422) outcomes are stored with their booking too. */
  resolved: { bookingId: string | null },
): Promise<InboundResult> {
  const businessId = endpoint.business_id;
  const target = await findTarget(trx, businessId, ev);
  resolved.bookingId = target.id;
  const wantStatus = ev.type === 'booking.cancelled' ? 'cancelled' : ev.status;
  // A cancelled booking cannot be revived from outside (the slot may be taken) → 409 INVALID_TRANSITION.
  if (target.status === 'cancelled' && wantStatus !== undefined && wantStatus !== 'cancelled') {
    throw errors.conflict('INVALID_TRANSITION', 'Отменённое бронирование нельзя вернуть', {
      from: target.status,
      to: wantStatus,
    });
  }
  // Checked after the terminal-state rule: reviving a cancelled booking stays a 409 whatever its age.
  const marks = await fieldWatermarks(trx, endpoint.id, target.id);
  const occurred = new Date(ev.occurred_at).getTime();
  const isStale = (f: InboundField) => {
    const mark = marks[f];
    return mark !== null && occurred < mark.getTime();
  };
  const staleFields: InboundField[] = [];
  const setsStatus = wantStatus !== undefined;
  const setsPayment = ev.payment_status !== undefined;
  if (setsStatus && isStale('status')) staleFields.push('status');
  if (setsPayment && isStale('payment_status')) staleFields.push('payment_status');
  const applyStatus = setsStatus && !staleFields.includes('status');
  const applyPayment = setsPayment && !staleFields.includes('payment_status');
  if (!applyStatus && !applyPayment) {
    throw errors.conflict(
      'STALE_EVENT',
      'Событие старше уже применённых изменений этих полей — не применено',
      { stale_fields: staleFields, status: target.status, payment_status: target.payment_status },
    );
  }

  const business = await trx
    .selectFrom('businesses')
    .select(['id', 'timezone'])
    .where('id', '=', businessId)
    .executeTakeFirstOrThrow();
  const current = await updateBooking(trx, {
    business,
    bookingId: target.id,
    expectedVersion: undefined,
    patch: {
      ...(applyPayment && { payment_status: ev.payment_status }),
      ...(applyStatus &&
        (wantStatus === 'cancelled'
          ? { cancel: { reason: ev.reason ?? null, cancelledBy: 'external' as const } }
          : { status: wantStatus })),
    },
    source: 'external',
    now,
  });
  return {
    event_id: ev.event_id,
    result: current.version !== target.version ? 'applied' : 'noop',
    booking_id: current.id,
    status: current.status,
    payment_status: current.payment_status,
    ...(staleFields.length > 0 && { stale_fields: staleFields }),
  };
}

export const inboundRoutes: FastifyPluginAsyncZod = async (app) => {
  registerRawJsonParser(app);

  app.post(
    '/integrations/inbound/:endpointId',
    {
      schema: {
        tags: ['integrations'],
        summary: 'Входящее событие внешней системы (HMAC-подпись секретом endpoint)',
        description:
          'Headers: X-Webhook-Timestamp (unix s), X-Webhook-Signature: sha256=hex(HMAC(secret, ts + "." + rawBody)). ' +
          'Body: InboundEventBody. Duplicates (same event_id) replay the stored status and body.',
        params: InboundEventParams,
        response: { 200: InboundResultDto },
      },
      config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const { endpointId } = req.params;
      const endpoint = await app.db
        .selectFrom('integration_endpoints')
        .select(['id', 'business_id', 'secret', 'is_active'])
        .where('id', '=', endpointId)
        .executeTakeFirst();
      const rawBody = req.rawBody ?? '';
      const verdict = endpoint
        ? verifySignature({
            secret: endpoint.secret,
            rawBody,
            timestamp: firstHeader(req.headers[WEBHOOK_HEADERS.timestamp]),
            signature: firstHeader(req.headers[WEBHOOK_HEADERS.signature]),
            nowSec: Math.floor(app.clock.now().getTime() / 1000),
          })
        : ({ ok: false, reason: 'mismatch' } as const);
      if (!endpoint || !verdict.ok) {
        const message =
          verdict.ok === false && verdict.reason === 'stale'
            ? 'Метка времени устарела (допуск 5 минут)'
            : verdict.ok === false && verdict.reason === 'missing'
              ? 'Нет заголовков подписи'
              : 'Неверная подпись';
        throw new AppError(401, 'INVALID_SIGNATURE', message);
      }
      if (!endpoint.is_active) throw errors.forbidden('Интеграция отключена');

      const parsed = InboundEventBody.safeParse(req.body);
      if (!parsed.success) throw zodValidationError(parsed.error);
      const ev = parsed.data;
      // A clock running ahead (or a bogus date) would otherwise make every later event of the booking look stale.
      if (new Date(ev.occurred_at).getTime() > app.clock.now().getTime() + SIGNATURE_TOLERANCE_SEC * 1000) {
        throw errors.validation('occurred_at в будущем', [
          {
            path: ['occurred_at'],
            message: `Не позже чем через ${SIGNATURE_TOLERANCE_SEC} с от текущего времени`,
          },
        ]);
      }

      const outcome = await withTx(app.db, async (trx) => {
        const claimed = await trx
          .insertInto('inbound_events')
          .values({
            business_id: endpoint.business_id,
            endpoint_id: endpoint.id,
            event_id: ev.event_id,
            type: ev.type,
            payload: req.body as object,
            result_status: PROCESSING,
            result_body: {},
          })
          .onConflict((oc) => oc.columns(['endpoint_id', 'event_id']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (!claimed) return null;

        let status: number;
        let body: InboundResult | ErrorResponse;
        const resolved = { bookingId: null as string | null };
        try {
          const result = await applyInbound(trx, endpoint, ev, app.clock.now(), resolved);
          status = 200;
          body = result;
        } catch (err) {
          if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
          status = err.statusCode;
          body = err.toBody();
        }
        await trx
          .updateTable('inbound_events')
          .set({ result_status: status, result_body: body, booking_id: resolved.bookingId })
          .where('id', '=', claimed.id)
          .execute();
        return { status, body, replayed: false };
      });

      let final = outcome;
      if (!final) {
        // Counted on the stored row, so the inbound log shows the event as repeated (no second effect).
        const stored = await app.db
          .updateTable('inbound_events')
          .set((eb) => ({
            duplicate_count: eb('duplicate_count', '+', 1),
            last_duplicate_at: app.clock.now(),
          }))
          .where('endpoint_id', '=', endpoint.id)
          .where('event_id', '=', ev.event_id)
          .returning(['result_status', 'result_body'])
          .executeTakeFirstOrThrow();
        reply.header('Idempotent-Replayed', 'true');
        final = { status: stored.result_status, body: stored.result_body as InboundResult, replayed: true };
      }
      // Stored error outcomes (404/409) are replayed with their original status.
      return (reply as FastifyReply).status(final.status).send(final.body);
    },
  );
};
