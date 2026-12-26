import { sql } from 'kysely';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  BusinessParams,
  CreateHallBody,
  HallDto,
  HallListQuery,
  HallListResponse,
  IdParams,
  PutWorkingHoursBody,
  UpdateHallBody,
  UpdateHallResponse,
  WorkingHoursResponse,
  type AffectedBooking,
} from '@hb/shared';
import type { DbOrTrx } from '../../db/index';
import type { Hall } from '../../db/types';
import { getBusiness } from '../../lib/business-guard';
import { errors } from '../../lib/errors';
import { assertOwnedId } from '../../lib/owned';
import { withTx } from '../../lib/tx';
import { lockHalls } from '../bookings/service';
import { strandedBookings } from '../bookings/validation';
import { toHallDto } from './mappers';
import { assertNoOverlaps, loadWorkingHours, replaceWorkingHours } from './working-hours';

const secured = { security: [{ bearer: [] }], tags: ['halls'] };

/** Hall of the business or 404 (also for halls of other tenants). */
export async function loadHallRow(
  db: DbOrTrx,
  businessId: string,
  hallId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<Hall> {
  let q = db.selectFrom('halls').selectAll().where('id', '=', hallId).where('business_id', '=', businessId);
  if (opts.forUpdate) q = q.forUpdate();
  const hall = await q.executeTakeFirst();
  if (!hall) throw errors.notFound('Зал не найден');
  return hall;
}

async function assertLocation(db: DbOrTrx, businessId: string, locationId: string): Promise<void> {
  const loc = await db
    .selectFrom('locations')
    .select('id')
    .where('id', '=', locationId)
    .where('business_id', '=', businessId)
    .executeTakeFirst();
  if (!loc) throw errors.notFound('Локация не найдена');
}

async function hallDto(db: DbOrTrx, hall: Hall): Promise<HallDto> {
  const hours = await loadWorkingHours(db, [hall.id]);
  return toHallDto(hall, hours.get(hall.id) ?? []);
}

/** Future bookings the hall's new settings no longer admit (reported, never changed automatically). */
async function affectedBookings(
  db: DbOrTrx,
  business: { id: string; timezone: string },
  hallId: string,
  now: Date,
): Promise<AffectedBooking[]> {
  return (await strandedBookings(db, business, hallId, now)).map(({ booking, violation }) => ({
    id: booking.id,
    starts_at: booking.starts_at.toISOString(),
    ends_at: booking.ends_at.toISOString(),
    client_name: booking.client_name,
    code: violation.code,
    message: violation.message,
  }));
}

/** /businesses/:bid/halls[/:id[/working-hours]] — registered inside businesses.ts. */
export const hallRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/businesses/:bid/halls',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured,
        params: BusinessParams,
        querystring: HallListQuery,
        response: { 200: HallListResponse },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      let q = app.db.selectFrom('halls').selectAll().where('business_id', '=', business.id);
      if (!req.query.include_inactive) q = q.where('is_active', '=', true);
      await assertOwnedId(app.db, 'locations', business.id, req.query.location_id);
      if (req.query.location_id) q = q.where('location_id', '=', req.query.location_id);
      const halls = await q.orderBy('sort_order').orderBy('name').orderBy('id').execute();
      const hours = await loadWorkingHours(
        app.db,
        halls.map((h) => h.id),
      );
      return { items: halls.map((h) => toHallDto(h, hours.get(h.id) ?? [])) };
    },
  );

  app.post(
    '/businesses/:bid/halls',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: BusinessParams, body: CreateHallBody, response: { 201: HallDto } },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const { working_hours, location_id, ...fields } = req.body;
      if (working_hours) assertNoOverlaps(working_hours);
      const dto = await withTx(app.db, async (trx) => {
        let locationId = location_id;
        if (locationId) await assertLocation(trx, business.id, locationId);
        else {
          const first = await trx
            .selectFrom('locations')
            .select('id')
            .where('business_id', '=', business.id)
            .orderBy('created_at')
            .orderBy('id')
            .executeTakeFirst();
          if (!first) throw errors.unprocessable('UNPROCESSABLE', 'Сначала создайте локацию');
          locationId = first.id;
        }
        // A new hall goes to the end of the list unless a position is given.
        const sortOrder =
          fields.sort_order ??
          (
            await trx
              .selectFrom('halls')
              .select(sql<number>`coalesce(max(sort_order) + 1, 0)::int`.as('next'))
              .where('business_id', '=', business.id)
              .executeTakeFirstOrThrow()
          ).next;
        const hall = await trx
          .insertInto('halls')
          .values({ ...fields, sort_order: sortOrder, business_id: business.id, location_id: locationId })
          .returningAll()
          .executeTakeFirstOrThrow();
        const intervals = working_hours ? await replaceWorkingHours(trx, hall.id, working_hours) : [];
        return toHallDto(hall, intervals);
      });
      return reply.status(201).send(dto);
    },
  );

  app.get(
    '/businesses/:bid/halls/:id',
    { preHandler: app.requireBusiness, schema: { ...secured, params: IdParams, response: { 200: HallDto } } },
    async (req) => hallDto(app.db, await loadHallRow(app.db, getBusiness(req).id, req.params.id)),
  );

  app.patch(
    '/businesses/:bid/halls/:id',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: IdParams, body: UpdateHallBody, response: { 200: UpdateHallResponse } },
    },
    async (req) => {
      const business = getBusiness(req);
      return withTx(app.db, async (trx): Promise<UpdateHallResponse> => {
        // The booking writers' per-hall lock: a booking being created now is either committed before this change
        // (and judged by affected_bookings below) or validated against the new settings after it.
        await lockHalls(trx, [req.params.id]);
        const current = await loadHallRow(trx, business.id, req.params.id, { forUpdate: true });
        if (req.body.location_id) await assertLocation(trx, business.id, req.body.location_id);
        const changes = Object.fromEntries(Object.entries(req.body).filter(([, v]) => v !== undefined));
        const hall =
          Object.keys(changes).length === 0
            ? current
            : await trx
                .updateTable('halls')
                .set(changes)
                .where('id', '=', current.id)
                .where('business_id', '=', business.id)
                .returningAll()
                .executeTakeFirstOrThrow();
        return {
          ...(await hallDto(trx, hall)),
          affected_bookings: await affectedBookings(trx, business, hall.id, app.clock.now()),
        };
      });
    },
  );

  app.delete(
    '/businesses/:bid/halls/:id',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: IdParams, response: { 204: z.null() } },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      await withTx(app.db, async (trx) => {
        const hall = await loadHallRow(trx, business.id, req.params.id, { forUpdate: true });
        const booking = await trx
          .selectFrom('bookings')
          .select('id')
          .where('hall_id', '=', hall.id)
          .where('business_id', '=', business.id)
          .limit(1)
          .executeTakeFirst();
        if (booking) {
          throw errors.conflict(
            'HAS_DEPENDENTS',
            'У зала есть бронирования — его нельзя удалить, но можно деактивировать',
          );
        }
        await trx
          .deleteFrom('halls')
          .where('id', '=', hall.id)
          .where('business_id', '=', business.id)
          .execute();
      });
      return reply.status(204).send(null);
    },
  );

  app.put(
    '/businesses/:bid/halls/:id/working-hours',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured,
        params: IdParams,
        body: PutWorkingHoursBody,
        response: { 200: WorkingHoursResponse },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      return withTx(app.db, async (trx) => {
        // Same per-hall lock as booking writers (see PATCH above); the row lock serializes concurrent replacements.
        await lockHalls(trx, [req.params.id]);
        const hall = await loadHallRow(trx, business.id, req.params.id, { forUpdate: true });
        const intervals = await replaceWorkingHours(trx, hall.id, req.body.intervals);
        return {
          hall_id: hall.id,
          intervals,
          affected_bookings: await affectedBookings(trx, business, hall.id, app.clock.now()),
        };
      });
    },
  );
};
