/**
 * External REST API for partner systems (CRM etc.): /external/bookings. Auth: `X-Api-Key` (scoped to the key's
 * business). Mutations reuse the booking write model (validation, pricing, outbox with source='external') and honor
 * `Idempotency-Key`; optimistic locking via body.version or `If-Match`.
 */
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import {
  BookingDto,
  ExternalBookingListQuery,
  ExternalBookingListResponse,
  ExternalBookingParams,
  ExternalCreateBookingBody,
  ExternalUpdateBookingBody,
} from '@hb/shared';
import { errors } from '../../lib/errors';
import { assertOwnedId } from '../../lib/owned';
import { expectedVersion, withEtag } from '../../lib/http';
import { toBookingDto } from '../bookings/mappers';
import { decodeCursor, encodeCursor, listBookingChanges, listBookings } from '../bookings/queries';
import { createBooking, updateBooking, type UpdateBookingInput } from '../bookings/service';
import { getApiKey, makeRequireApiKey } from './api-key-auth';
import { withIdempotency } from './idempotency';

type ExternalPatch = z.output<typeof ExternalUpdateBookingBody>;

/** A PATCH through the booking write model as ONE change (one version bump, one event with source='external'). */
function toPatch(b: ExternalPatch): UpdateBookingInput['patch'] {
  return {
    ...(b.hall_id !== undefined && { hall_id: b.hall_id }),
    ...(b.starts_at !== undefined && { starts_at: new Date(b.starts_at) }),
    ...(b.ends_at !== undefined && { ends_at: new Date(b.ends_at) }),
    ...(b.comment !== undefined && { comment: b.comment }),
    ...(b.status !== undefined && b.status !== 'cancelled' && { status: b.status }),
    ...(b.payment_status !== undefined && { payment_status: b.payment_status }),
    ...(b.external_ref !== undefined && { external_ref: b.external_ref }),
    // Cancelling an already cancelled booking is a no-op (PATCH describes the desired state).
    ...(b.status === 'cancelled' && {
      cancel: { reason: b.cancel_reason ?? null, cancelledBy: 'external' as const },
    }),
  };
}

/**
 * Optimistic locking is mandatory for changes computed from a view of the booking (time, hall, status, cancel): a
 * stale CRM view must get 409, not overwrite a newer admin move. payment_status, external_ref and comment are
 * absolute facts / notes of the external system and may be set without a version.
 */
function needsVersion(b: ExternalPatch): boolean {
  return (
    b.hall_id !== undefined || b.starts_at !== undefined || b.ends_at !== undefined || b.status !== undefined
  );
}

export const externalRoutes: FastifyPluginAsyncZod = async (app) => {
  const requireApiKey = makeRequireApiKey(app);
  const tags = ['external API'];
  const security = [{ apiKey: [] }];
  // Runs after requireApiKey (preHandler hook, appended after the route's own preHandler): the bucket is the
  // authenticated key's id — never the secret itself, and an unauthenticated header value never creates a bucket.
  // Failed authentications are limited per address inside requireApiKey.
  const rateLimit = {
    max: 300,
    timeWindow: '1 minute',
    hook: 'preHandler' as const,
    keyGenerator: (req: FastifyRequest) => `key:${getApiKey(req).apiKeyId}`,
  };

  app.get(
    '/external/bookings',
    {
      preHandler: requireApiKey,
      config: { rateLimit },
      schema: {
        tags,
        security,
        summary:
          'Список бронирований (пересекающих [from, to)); синхронизация: updated_since, затем cursor = next_cursor',
        description:
          'Лента изменений (cursor) отдаёт только записи транзакций, завершённых раньше самой старой ещё открытой ' +
          'транзакции в кластере БД: так поздно закоммиченная запись никогда не окажется позади выданного курсора. ' +
          'Поэтому лента может отставать на время самой долгой транзакции (ограничено таймаутами сессий БД, ' +
          'текущее отставание — change_feed_lag_sec в GET /api/health). Пустая страница с прежним next_cursor — ' +
          'повторите запрос позже.',
        querystring: ExternalBookingListQuery,
        response: { 200: ExternalBookingListResponse },
      },
    },
    async (req) => {
      const { business } = getApiKey(req);
      const q = req.query;
      await assertOwnedId(app.db, 'halls', business.id, q.hall_id);
      const filter = {
        from: q.from ? new Date(q.from) : undefined,
        to: q.to ? new Date(q.to) : undefined,
        hallId: q.hall_id,
        status: q.status,
        limit: q.limit,
      };
      if (q.cursor !== undefined || q.updated_since !== undefined) {
        const after = q.cursor !== undefined ? decodeCursor(q.cursor) : undefined;
        if (after === null) throw errors.validation('Некорректный cursor');
        const { rows, next } = await listBookingChanges(app.db, business.id, {
          ...filter,
          after,
          updatedSince: q.updated_since ? new Date(q.updated_since) : undefined,
        });
        return { items: rows.map(toBookingDto), next_cursor: next ? encodeCursor(next) : null };
      }
      const rows = await listBookings(app.db, business.id, filter);
      return { items: rows.map(toBookingDto), next_cursor: null };
    },
  );

  app.get(
    '/external/bookings/:id',
    {
      preHandler: requireApiKey,
      config: { rateLimit },
      schema: {
        tags,
        security,
        summary: 'Бронирование по id',
        params: ExternalBookingParams,
        response: { 200: BookingDto },
      },
    },
    async (req, reply) => {
      const { business } = getApiKey(req);
      const row = await app.db
        .selectFrom('bookings')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('business_id', '=', business.id)
        .executeTakeFirst();
      if (!row) throw errors.notFound('Бронирование не найдено');
      withEtag(reply, row.version);
      return toBookingDto(row);
    },
  );

  app.post(
    '/external/bookings',
    {
      preHandler: requireApiKey,
      config: { rateLimit },
      schema: {
        tags,
        security,
        summary: 'Создать бронирование (source=external). Поддерживает Idempotency-Key',
        body: ExternalCreateBookingBody,
        response: { 201: BookingDto },
      },
    },
    async (req, reply) => {
      const { business, apiKeyId } = getApiKey(req);
      const now = app.clock.now();
      const b = req.body;
      return withIdempotency(
        { db: app.db, now, businessId: business.id, apiKeyId },
        req,
        reply,
        async (trx) => {
          const row = await createBooking(trx, {
            business,
            hallId: b.hall_id,
            start: new Date(b.starts_at),
            end: new Date(b.ends_at),
            clientName: b.client_name,
            clientPhone: b.client_phone,
            comment: b.comment ?? null,
            status: b.status,
            source: 'external',
            externalRef: b.external_ref ?? null,
            now,
          });
          withEtag(reply, row.version);
          return { status: 201, body: toBookingDto(row) };
        },
      );
    },
  );

  app.patch(
    '/external/bookings/:id',
    {
      preHandler: requireApiKey,
      config: { rateLimit },
      schema: {
        tags,
        security,
        summary: 'Изменить / перенести / отменить бронирование. Idempotency-Key, version или If-Match',
        params: ExternalBookingParams,
        body: ExternalUpdateBookingBody,
        response: { 200: BookingDto },
      },
    },
    async (req, reply) => {
      const { business, apiKeyId } = getApiKey(req);
      const now = app.clock.now();
      const b = req.body;
      const version = expectedVersion(req, b.version);
      if (version === undefined && needsVersion(b)) {
        throw errors.badRequest(
          'Для переноса, смены статуса или отмены укажите версию бронирования (version или If-Match)',
        );
      }
      const bookingId = req.params.id;
      return withIdempotency(
        { db: app.db, now, businessId: business.id, apiKeyId },
        req,
        reply,
        async (trx) => {
          const row = await updateBooking(trx, {
            business,
            bookingId,
            expectedVersion: version,
            patch: toPatch(b),
            source: 'external',
            now,
          });
          withEtag(reply, row.version);
          return { status: 200, body: toBookingDto(row) };
        },
      );
    },
  );
};
