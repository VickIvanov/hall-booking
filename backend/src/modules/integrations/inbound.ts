/**
 * Inbound events from an external system: POST /integrations/inbound/:endpointId.
 *
 *  1. HMAC over the exact raw body with the endpoint secret (same scheme as outbound); stale timestamp (>5 min),
 *     bad signature or unknown endpoint → 401 INVALID_SIGNATURE (unknown endpoints are not revealed).
 *  2. Dedupe: the inbound_events row (UNIQUE endpoint_id+event_id) is inserted first in the same transaction as the
 *     effect. A concurrent duplicate blocks on the unique index until the first commits, then replays the stored
 *     result — so every event has exactly one effect, and all repeats get the same status + body.
 *  3. Business outcomes are stored too: unknown booking → 404, invalid transition → 409 (replayed on repeat).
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
import { verifySignature, WEBHOOK_HEADERS } from '@hb/shared/webhook-signature';
import { type z } from 'zod';
import type { Trx } from '../../db/index';
import type { Booking } from '../../db/types';
import { AppError, errors } from '../../lib/errors';
import { registerRawJsonParser } from '../../lib/raw-body';
import { withTx } from '../../lib/tx';
import { cancelBooking, changeBookingStatus, lockBooking, setPaymentStatus } from '../bookings/service';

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

/** Applies the event; returns the 200 body. Throws AppError (4xx) for business outcomes. */
async function applyInbound(
  trx: Trx,
  businessId: string,
  ev: ParsedEvent,
  now: Date,
): Promise<InboundResult> {
  const target = await findTarget(trx, businessId, ev);
  const business = await trx
    .selectFrom('businesses')
    .select(['id', 'timezone'])
    .where('id', '=', businessId)
    .executeTakeFirstOrThrow();
  const base = { business, bookingId: target.id, source: 'external' as const };
  let current = target;

  const wantStatus = ev.type === 'booking.cancelled' ? 'cancelled' : ev.status;
  // A cancelled booking cannot be revived from outside (the slot may be taken) → 409 INVALID_TRANSITION.
  if (current.status === 'cancelled' && wantStatus !== undefined && wantStatus !== 'cancelled') {
    throw errors.conflict('INVALID_TRANSITION', 'Отменённое бронирование нельзя вернуть', {
      from: current.status,
      to: wantStatus,
    });
  }
  if (ev.payment_status !== undefined && ev.payment_status !== current.payment_status) {
    current = await setPaymentStatus(trx, { ...base, paymentStatus: ev.payment_status });
  }
  if (wantStatus !== undefined && wantStatus !== current.status) {
    current =
      wantStatus === 'cancelled'
        ? await cancelBooking(trx, {
            ...base,
            reason: ev.reason ?? null,
            cancelledBy: 'external',
            now,
          })
        : await changeBookingStatus(trx, { ...base, status: wantStatus, now });
  }
  return {
    event_id: ev.event_id,
    result: current.version !== target.version ? 'applied' : 'noop',
    booking_id: current.id,
    status: current.status,
    payment_status: current.payment_status,
  };
}

function errorBody(err: AppError): ErrorResponse {
  return {
    error: {
      code: err.code,
      message: err.message,
      ...(err.details !== undefined && { details: err.details }),
    },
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

      const ev = InboundEventBody.parse(req.body);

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
        let bookingId: string | null = null;
        try {
          const result = await applyInbound(trx, endpoint.business_id, ev, app.clock.now());
          status = 200;
          body = result;
          bookingId = result.booking_id;
        } catch (err) {
          if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
          status = err.statusCode;
          body = errorBody(err);
        }
        await trx
          .updateTable('inbound_events')
          .set({ result_status: status, result_body: body, booking_id: bookingId })
          .where('id', '=', claimed.id)
          .execute();
        return { status, body, replayed: false };
      });

      let final = outcome;
      if (!final) {
        const stored = await app.db
          .selectFrom('inbound_events')
          .select(['result_status', 'result_body'])
          .where('endpoint_id', '=', endpoint.id)
          .where('event_id', '=', ev.event_id)
          .executeTakeFirstOrThrow();
        reply.header('Idempotent-Replayed', 'true');
        final = { status: stored.result_status, body: stored.result_body as InboundResult, replayed: true };
      }
      // Stored error outcomes (404/409) are replayed with their original status.
      return (reply as FastifyReply).status(final.status).send(final.body);
    },
  );
};
