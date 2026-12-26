import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  AdminCreateBookingBody,
  AdminUpdateBookingBody,
  AdminUpdateBookingResponse,
  AvailabilityQuery,
  AvailabilityResponse,
  BookingDto,
  BookingListQuery,
  BookingListResponse,
  BusinessParams,
  CancelBookingBody,
  CancelSeriesBody,
  CancelSeriesResponse,
  ClientCreateBookingBody,
  CreateSeriesBody,
  CreateSeriesResponse,
  IdParams,
  MyBookingDto,
  MyBookingParams,
  MyBookingsQuery,
  MyBookingsResponse,
  MyCancelBody,
  PublicBusinessDto,
  SeriesDto,
  SlugParams,
  UpdatePaymentStatusBody,
} from '@hb/shared';
import { getBusiness } from '../../lib/business-guard';
import { requireUser } from '../../lib/auth';
import { sha256Hex } from '../../lib/crypto';
import { errors } from '../../lib/errors';
import { assertOwnedId } from '../../lib/owned';
import { expectedVersion, withEtag } from '../../lib/http';
import { withTx } from '../../lib/tx';
import { loadBusinessBySlug } from '../businesses/lookup';
import { computeAvailability } from './availability';
import {
  assertClientBookingQuota,
  canClientCancel,
  getMyBooking,
  listMyBookings,
  ownedBy,
  publicBusiness,
} from './client';
import { toBookingDto } from './mappers';
import { listBookings } from './queries';
import { cancelSeries, createSeries, getSeries } from './series';
import { cancelBooking, createBooking, setPaymentStatus, updateBookingDetailed } from './service';

/**
 * Bookings (prefix /api/v1):
 *  Admin:  GET|POST /businesses/:bid/bookings, GET|PATCH /businesses/:bid/bookings/:id,
 *          POST /businesses/:bid/bookings/:id/cancel, PATCH /businesses/:bid/bookings/:id/payment-status,
 *          GET /businesses/:bid/availability,
 *          POST /businesses/:bid/series, GET /businesses/:bid/series/:id, POST /businesses/:bid/series/:id/cancel
 *  Public: GET /public/:slug, GET /public/:slug/availability, POST /public/:slug/bookings (requireAuth)
 *  Client: GET /me/bookings, POST /me/bookings/:id/cancel (requireAuth)
 * Every create/update/cancel emits an outbox event in the same transaction — see bookings/service.ts,
 * the booking write model shared with the integrations module.
 */

const MAX_LIST_RANGE_MS = 93 * 24 * 3_600_000;

const bookingRoutes: FastifyPluginAsyncZod = async (app) => {
  const admin = { preHandler: app.requireBusiness };
  const tags = ['bookings'];

  // ───────────── admin ─────────────

  app.get(
    '/businesses/:bid/bookings',
    {
      ...admin,
      schema: {
        tags,
        params: BusinessParams,
        querystring: BookingListQuery,
        response: { 200: BookingListResponse },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      const from = new Date(req.query.from);
      const to = new Date(req.query.to);
      if (to <= from) throw errors.validation('Параметр to должен быть позже from');
      if (to.getTime() - from.getTime() > MAX_LIST_RANGE_MS)
        throw errors.validation('Слишком большой период (максимум 93 дня)');
      await assertOwnedId(app.db, 'halls', business.id, req.query.hall_id);
      const rows = await listBookings(app.db, business.id, {
        from,
        to,
        hallId: req.query.hall_id,
        includeCancelled: Boolean(req.query.include_cancelled),
        refundDue: Boolean(req.query.refund_due),
      });
      return { items: rows.map(toBookingDto) };
    },
  );

  app.get(
    '/businesses/:bid/bookings/:id',
    { ...admin, schema: { tags, params: IdParams, response: { 200: BookingDto } } },
    async (req, reply) => {
      const row = await app.db
        .selectFrom('bookings')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('business_id', '=', getBusiness(req).id)
        .executeTakeFirst();
      if (!row) throw errors.notFound('Бронирование не найдено');
      withEtag(reply, row.version);
      return toBookingDto(row);
    },
  );

  app.post(
    '/businesses/:bid/bookings',
    {
      ...admin,
      schema: { tags, params: BusinessParams, body: AdminCreateBookingBody, response: { 201: BookingDto } },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const user = requireUser(req);
      const b = req.body;
      const row = await withTx(app.db, (trx) =>
        createBooking(trx, {
          business,
          hallId: b.hall_id,
          start: new Date(b.starts_at),
          end: new Date(b.ends_at),
          clientName: b.client_name,
          clientPhone: b.client_phone,
          comment: b.comment ?? null,
          promoCode: b.promo_code || null,
          status: b.status,
          paymentStatus: b.payment_status,
          source: 'admin',
          createdBy: user.id,
          now: app.clock.now(),
        }),
      );
      withEtag(reply, row.version);
      return reply.status(201).send(toBookingDto(row));
    },
  );

  app.patch(
    '/businesses/:bid/bookings/:id',
    {
      ...admin,
      schema: {
        tags,
        params: IdParams,
        body: AdminUpdateBookingBody,
        response: { 200: AdminUpdateBookingResponse },
      },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const version = expectedVersion(req, req.body.version);
      if (version === undefined)
        throw errors.badRequest('Укажите версию бронирования (поле version или заголовок If-Match)');
      const { hall_id, starts_at, ends_at, client_name, client_phone, comment, status } = req.body;
      const { before, after: row } = await withTx(app.db, (trx) =>
        updateBookingDetailed(trx, {
          business,
          bookingId: req.params.id,
          expectedVersion: version,
          patch: {
            hall_id,
            starts_at: starts_at ? new Date(starts_at) : undefined,
            ends_at: ends_at ? new Date(ends_at) : undefined,
            client_name,
            client_phone,
            comment,
            status,
          },
          source: 'admin',
          now: app.clock.now(),
        }),
      );
      withEtag(reply, row.version);
      return {
        ...toBookingDto(row),
        ...(row.total_price !== before.total_price && {
          price_change: {
            previous_total: before.total_price,
            new_total: row.total_price,
            paid: before.payment_status === 'paid',
          },
        }),
      };
    },
  );

  app.post(
    '/businesses/:bid/bookings/:id/cancel',
    {
      ...admin,
      schema: { tags, params: IdParams, body: CancelBookingBody.nullish(), response: { 200: BookingDto } },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const row = await withTx(app.db, (trx) =>
        cancelBooking(trx, {
          business,
          bookingId: req.params.id,
          expectedVersion: expectedVersion(req, req.body?.version),
          reason: req.body?.reason || null,
          cancelledBy: 'admin',
          source: 'admin',
          now: app.clock.now(),
        }),
      );
      withEtag(reply, row.version);
      return toBookingDto(row);
    },
  );

  app.patch(
    '/businesses/:bid/bookings/:id/payment-status',
    {
      ...admin,
      schema: { tags, params: IdParams, body: UpdatePaymentStatusBody, response: { 200: BookingDto } },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const row = await withTx(app.db, (trx) =>
        setPaymentStatus(trx, {
          business,
          bookingId: req.params.id,
          expectedVersion: expectedVersion(req, req.body.version),
          paymentStatus: req.body.payment_status,
          source: 'admin',
        }),
      );
      withEtag(reply, row.version);
      return toBookingDto(row);
    },
  );

  app.get(
    '/businesses/:bid/availability',
    {
      ...admin,
      schema: {
        tags,
        params: BusinessParams,
        querystring: AvailabilityQuery,
        response: { 200: AvailabilityResponse },
      },
    },
    async (req) =>
      computeAvailability(app.db, {
        business: getBusiness(req),
        date: req.query.date,
        hallId: req.query.hall_id,
        // An admin asking for a specific hall sees it even when it is inactive.
        includeInactive: Boolean(req.query.hall_id),
        now: app.clock.now(),
      }),
  );

  // ───────────── series (regular bookings) ─────────────

  app.post(
    '/businesses/:bid/series',
    {
      ...admin,
      schema: {
        tags,
        params: BusinessParams,
        body: CreateSeriesBody,
        response: { 201: CreateSeriesResponse },
      },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const b = req.body;
      const result = await withTx(app.db, (trx) =>
        createSeries(trx, {
          business,
          hallId: b.hall_id,
          firstStartsAt: new Date(b.first_starts_at),
          durationMin: b.duration_min,
          count: b.count,
          intervalWeeks: b.interval_weeks,
          clientName: b.client_name,
          clientPhone: b.client_phone,
          comment: b.comment ?? null,
          allOrNothing: b.all_or_nothing,
          createdBy: requireUser(req).id,
          now: app.clock.now(),
        }),
      );
      return reply.status(201).send(result);
    },
  );

  app.get(
    '/businesses/:bid/series/:id',
    { ...admin, schema: { tags, params: IdParams, response: { 200: SeriesDto } } },
    async (req) => getSeries(app.db, getBusiness(req), req.params.id),
  );

  app.post(
    '/businesses/:bid/series/:id/cancel',
    {
      ...admin,
      schema: {
        tags,
        params: IdParams,
        body: CancelSeriesBody.nullish(),
        response: { 200: CancelSeriesResponse },
      },
    },
    async (req) => {
      const cancelled = await withTx(app.db, (trx) =>
        cancelSeries(trx, {
          business: getBusiness(req),
          seriesId: req.params.id,
          reason: req.body?.reason || null,
          now: app.clock.now(),
        }),
      );
      return { cancelled: cancelled.map(toBookingDto) };
    },
  );

  // ───────────── public (by slug, no auth except creating a booking) ─────────────

  app.get(
    '/public/:slug',
    { schema: { tags: ['public'], params: SlugParams, response: { 200: PublicBusinessDto } } },
    async (req) => publicBusiness(app.db, await loadBusinessBySlug(app.db, req.params.slug)),
  );

  app.get(
    '/public/:slug/availability',
    {
      config: { rateLimit: { max: 240, timeWindow: '1 minute' } },
      schema: {
        tags: ['public'],
        params: SlugParams,
        querystring: AvailabilityQuery,
        response: { 200: AvailabilityResponse },
      },
    },
    async (req) =>
      computeAvailability(app.db, {
        business: await loadBusinessBySlug(app.db, req.params.slug),
        date: req.query.date,
        hallId: req.query.hall_id,
        includeInactive: false,
        now: app.clock.now(),
      }),
  );

  app.post(
    '/public/:slug/bookings',
    {
      preHandler: app.requireAuth,
      // Per session (not only per address): one account cannot flood bookings from many IPs either.
      config: {
        rateLimit: {
          max: 30,
          timeWindow: '1 minute',
          keyGenerator: (req: { ip: string; headers: { authorization?: string } }) =>
            req.headers.authorization ? sha256Hex(req.headers.authorization) : req.ip,
        },
      },
      schema: {
        tags: ['public'],
        params: SlugParams,
        body: ClientCreateBookingBody,
        response: { 201: MyBookingDto },
      },
    },
    async (req, reply) => {
      const user = requireUser(req);
      const b = req.body;
      // PROMO_INVALID reveals whether a code exists: same per-address budget as promo quotes (sessions are cheap).
      if (b.promo_code) await app.limiters.promo.consume(req);
      const business = await loadBusinessBySlug(app.db, req.params.slug);
      const clientName = user.name ?? b.client_name;
      if (!clientName)
        throw errors.validation('Укажите имя', [{ path: '/client_name', message: 'Укажите имя' }]);
      const now = app.clock.now();
      const dto = await withTx(app.db, async (trx) => {
        if (!user.name && b.client_name) {
          await trx
            .updateTable('users')
            .set({ name: b.client_name })
            .where('id', '=', user.id)
            .where('name', 'is', null)
            .execute();
        }
        await assertClientBookingQuota(trx, {
          userId: user.id,
          businessId: business.id,
          now,
          max: app.config.CLIENT_MAX_ACTIVE_BOOKINGS,
        });
        const row = await createBooking(trx, {
          business,
          hallId: b.hall_id,
          start: new Date(b.starts_at),
          end: new Date(b.ends_at),
          clientName,
          clientPhone: user.phone,
          clientUserId: user.id,
          comment: b.comment ?? null,
          promoCode: b.promo_code || null,
          status: 'confirmed',
          source: 'client',
          createdBy: user.id,
          now,
        });
        return getMyBooking(trx, user, row.id, now);
      });
      return reply.status(201).send(dto);
    },
  );

  // ───────────── client cabinet (all businesses) ─────────────

  app.get(
    '/me/bookings',
    {
      preHandler: app.requireAuth,
      schema: { tags: ['me'], querystring: MyBookingsQuery, response: { 200: MyBookingsResponse } },
    },
    async (req) => ({
      items: await listMyBookings(app.db, requireUser(req), req.query.scope, app.clock.now()),
    }),
  );

  app.post(
    '/me/bookings/:id/cancel',
    {
      preHandler: app.requireAuth,
      schema: {
        tags: ['me'],
        params: MyBookingParams,
        body: MyCancelBody.nullish(),
        response: { 200: MyBookingDto },
      },
    },
    async (req) => {
      const user = requireUser(req);
      const now = app.clock.now();
      return withTx(app.db, async (trx) => {
        const row = await trx
          .selectFrom('bookings')
          .selectAll()
          .where('id', '=', req.params.id)
          .where(ownedBy(user))
          .forUpdate()
          .executeTakeFirst();
        if (!row) throw errors.notFound('Бронирование не найдено');
        if (row.status === 'cancelled')
          throw errors.conflict('INVALID_TRANSITION', 'Бронирование уже отменено', { status: row.status });
        const business = await trx
          .selectFrom('businesses')
          .select(['id', 'timezone', 'cancel_policy_hours'])
          .where('id', '=', row.business_id)
          .executeTakeFirstOrThrow();
        if (!canClientCancel(row, business.cancel_policy_hours, now)) {
          throw errors.unprocessable(
            'CANCEL_POLICY',
            now >= row.starts_at
              ? 'Бронирование уже началось — отмена невозможна'
              : `Отменить можно не позднее чем за ${business.cancel_policy_hours} ч до начала`,
            { cancel_policy_hours: business.cancel_policy_hours },
          );
        }
        await cancelBooking(trx, {
          business,
          bookingId: row.id,
          reason: req.body?.reason || null,
          cancelledBy: 'client',
          source: 'client',
          now,
          locked: row,
        });
        return getMyBooking(trx, user, row.id, now);
      });
    },
  );
};

export default bookingRoutes;
