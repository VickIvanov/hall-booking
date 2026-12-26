/**
 * External REST API for partner systems (CRM etc.): /external/bookings. Auth: `X-Api-Key` (scoped to the key's
 * business). Mutations reuse the booking write model (validation, pricing, outbox with source='external') and honor
 * `Idempotency-Key`; optimistic locking via body.version or `If-Match`.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import {
  BookingDto,
  BookingListResponse,
  ExternalBookingListQuery,
  ExternalBookingParams,
  ExternalCreateBookingBody,
  ExternalUpdateBookingBody,
} from '@hb/shared';
import type { Trx } from '../../db/index';
import type { Booking, Business } from '../../db/types';
import { errors } from '../../lib/errors';
import { toBookingDto, toBookingSnapshot } from '../../lib/mappers';
import { emitEvent } from '../../lib/outbox';
import {
  assertVersion,
  cancelBooking,
  createBooking,
  lockBooking,
  setPaymentStatus,
  snapshotDiff,
  updateBooking,
} from '../bookings/service';
import { getApiKey, makeRequireApiKey } from './api-key-auth';
import { withIdempotency } from './idempotency';

/** body.version wins, else `If-Match: "3"` / `W/"3"` / `3`. */
function expectedVersion(req: FastifyRequest, bodyVersion: number | undefined): number | undefined {
  if (bodyVersion !== undefined) return bodyVersion;
  const header = req.headers['if-match'];
  if (typeof header !== 'string' || header.trim() === '') return undefined;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(header.trim());
  if (!m) throw errors.badRequest('Некорректный заголовок If-Match: ожидается версия бронирования');
  return Number(m[1]);
}

async function setExternalRef(trx: Trx, before: Booking, externalRef: string | null): Promise<Booking> {
  const after = await trx
    .updateTable('bookings')
    .set({ external_ref: externalRef, version: before.version + 1 })
    .where('id', '=', before.id)
    .where('business_id', '=', before.business_id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await emitEvent(
    trx,
    after.business_id,
    'booking.updated',
    { booking: toBookingSnapshot(after), previous: snapshotDiff(before, after) },
    'external',
  );
  return after;
}

type ExternalPatch = z.output<typeof ExternalUpdateBookingBody>;

/**
 * Applies a PATCH through the booking write model (each step emits its own outbox event with source='external'):
 * move/edit → external_ref → payment status → cancel. Version is checked once, before the first step.
 */
async function applyExternalPatch(
  trx: Trx,
  input: {
    business: Business;
    bookingId: string;
    version: number | undefined;
    body: ExternalPatch;
    now: Date;
  },
): Promise<Booking> {
  const { business, bookingId, body: b, now } = input;
  // Same lock order as every booking write (halls, then the row): the steps below re-take them re-entrantly.
  const before = await lockBooking(trx, business.id, bookingId, { hallLock: true, targetHallId: b.hall_id });
  assertVersion(before, input.version);
  let cur = before;

  const patch = {
    ...(b.hall_id !== undefined && { hall_id: b.hall_id }),
    ...(b.starts_at !== undefined && { starts_at: new Date(b.starts_at) }),
    ...(b.ends_at !== undefined && { ends_at: new Date(b.ends_at) }),
    ...(b.comment !== undefined && { comment: b.comment }),
    ...(b.status !== undefined && b.status !== 'cancelled' && { status: b.status }),
  };
  if (Object.keys(patch).length > 0) {
    cur = await updateBooking(trx, {
      business,
      bookingId,
      expectedVersion: undefined,
      patch,
      source: 'external',
      now,
    });
  }
  if (b.external_ref !== undefined && b.external_ref !== cur.external_ref) {
    cur = await setExternalRef(trx, cur, b.external_ref);
  }
  if (b.payment_status !== undefined) {
    cur = await setPaymentStatus(trx, {
      business,
      bookingId,
      paymentStatus: b.payment_status,
      source: 'external',
    });
  }
  // Cancelling an already cancelled booking is a no-op (PATCH describes the desired state).
  if (b.status === 'cancelled' && cur.status !== 'cancelled') {
    cur = await cancelBooking(trx, {
      business,
      bookingId,
      reason: b.cancel_reason ?? null,
      cancelledBy: 'external',
      source: 'external',
      now,
    });
  }
  return cur;
}

function withEtag(reply: FastifyReply, version: number): FastifyReply {
  return reply.header('ETag', `"${version}"`);
}

export const externalRoutes: FastifyPluginAsyncZod = async (app) => {
  const requireApiKey = makeRequireApiKey(app);
  const tags = ['external API'];
  const security = [{ apiKey: [] }];
  const rateLimit = {
    max: 300,
    timeWindow: '1 minute',
    keyGenerator: (req: FastifyRequest) => String(req.headers['x-api-key'] ?? req.ip),
  };

  app.get(
    '/external/bookings',
    {
      preHandler: requireApiKey,
      config: { rateLimit },
      schema: {
        tags,
        security,
        summary: 'Список бронирований (пересекающих [from, to); updated_since — для синхронизации)',
        querystring: ExternalBookingListQuery,
        response: { 200: BookingListResponse },
      },
    },
    async (req) => {
      const { business } = getApiKey(req);
      const q = req.query;
      let query = app.db.selectFrom('bookings').selectAll().where('business_id', '=', business.id);
      if (q.from) query = query.where('ends_at', '>', new Date(q.from));
      if (q.to) query = query.where('starts_at', '<', new Date(q.to));
      if (q.hall_id) query = query.where('hall_id', '=', q.hall_id);
      if (q.status) query = query.where('status', '=', q.status);
      if (q.updated_since) query = query.where('updated_at', '>=', new Date(q.updated_since));
      const rows = await query
        .orderBy(q.updated_since ? 'updated_at' : 'starts_at')
        .orderBy('id')
        .limit(q.limit)
        .execute();
      return { items: rows.map(toBookingDto) };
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
      const bookingId = req.params.id;
      return withIdempotency(
        { db: app.db, now, businessId: business.id, apiKeyId },
        req,
        reply,
        async (trx) => {
          const row = await applyExternalPatch(trx, { business, bookingId, version, body: b, now });
          withEtag(reply, row.version);
          return { status: 200, body: toBookingDto(row) };
        },
      );
    },
  );
};
