import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  AnalyticsQuery,
  AnalyticsResponse,
  BusinessDto,
  BusinessListResponse,
  BusinessParams,
  CreateBusinessBody,
  CreateLocationBody,
  IdParams,
  LocationDto,
  LocationListResponse,
  SlugCheckQuery,
  SlugCheckResponse,
  UpdateBusinessBody,
  UpdateLocationBody,
} from '@hb/shared';
import type { DbOrTrx } from '../db/index';
import { requireUser } from '../lib/auth';
import { getBusiness, requireRole } from '../lib/business-guard';
import { errors } from '../lib/errors';
import { isPgError } from '../lib/pg-errors';
import { withTx } from '../lib/tx';
import { businessAnalytics } from './businesses/analytics';
import { hallRoutes } from './businesses/hall-routes';
import { toBusinessDto } from './businesses/mappers';
import { findFreeSlug, isValidSlug, slugify } from './businesses/slug';

/**
 * Businesses (prefix /api/v1; all /businesses/:bid/* use preHandler: app.requireBusiness):
 *  POST /businesses, GET /businesses, GET /businesses/slug-check
 *  GET|PATCH /businesses/:bid                         (settings; PATCH is owner-only)
 *  GET|POST /businesses/:bid/locations, PATCH|DELETE /businesses/:bid/locations/:id
 *  GET|POST /businesses/:bid/halls, GET|PATCH|DELETE /businesses/:bid/halls/:id   (businesses/hall-routes.ts)
 *  PUT /businesses/:bid/halls/:id/working-hours
 *  GET /businesses/:bid/analytics
 */

export const DEFAULT_LOCATION_NAME = 'Основная локация';
const SLUG_RACE_RETRIES = 5;

const secured = (tag: string) => ({ security: [{ bearer: [] }], tags: [tag] });

const isSlugConflict = (err: unknown) => isPgError(err, '23505') && err.constraint === 'businesses_slug_key';

async function locationDto(db: DbOrTrx, businessId: string, id: string): Promise<LocationDto> {
  const row = await db
    .selectFrom('locations')
    .leftJoin('halls', (j) => j.onRef('halls.location_id', '=', 'locations.id'))
    .select(['locations.id', 'locations.name', 'locations.address'])
    .select((eb) => eb.fn.count<number>('halls.id').as('halls_count'))
    .where('locations.business_id', '=', businessId)
    .where('locations.id', '=', id)
    .groupBy('locations.id')
    .executeTakeFirst();
  if (!row) throw errors.notFound('Локация не найдена');
  return row;
}

const businessRoutes: FastifyPluginAsyncZod = async (app) => {
  const toDto = (row: Parameters<typeof toBusinessDto>[0], role: Parameters<typeof toBusinessDto>[1]) =>
    toBusinessDto(row, role, app.config.PUBLIC_WEB_URL);

  // ───────────── businesses ─────────────

  app.post(
    '/businesses',
    {
      preHandler: app.requireAuth,
      schema: { ...secured('businesses'), body: CreateBusinessBody, response: { 201: BusinessDto } },
    },
    async (req, reply) => {
      const user = requireUser(req);
      const { name, slug: requested, timezone } = req.body;
      // Generated slugs are retried on a concurrent collision; an explicitly requested one is not (→ 409).
      for (let attempt = 0; ; attempt += 1) {
        const slug = requested ?? (await findFreeSlug(app.db, slugify(name)));
        try {
          const business = await withTx(app.db, async (trx) => {
            const row = await trx
              .insertInto('businesses')
              .values({ name, slug, timezone })
              .returningAll()
              .executeTakeFirstOrThrow();
            await trx
              .insertInto('business_members')
              .values({ business_id: row.id, user_id: user.id, role: 'owner' })
              .execute();
            await trx
              .insertInto('locations')
              .values({ business_id: row.id, name: DEFAULT_LOCATION_NAME })
              .execute();
            return row;
          });
          return reply.status(201).send(toDto(business, 'owner'));
        } catch (err) {
          if (!requested && isSlugConflict(err) && attempt < SLUG_RACE_RETRIES) continue;
          throw err;
        }
      }
    },
  );

  app.get(
    '/businesses',
    {
      preHandler: app.requireAuth,
      schema: { ...secured('businesses'), response: { 200: BusinessListResponse } },
    },
    async (req) => {
      const user = requireUser(req);
      const rows = await app.db
        .selectFrom('businesses')
        .innerJoin('business_members', 'business_members.business_id', 'businesses.id')
        .selectAll('businesses')
        .select('business_members.role')
        .where('business_members.user_id', '=', user.id)
        .orderBy('businesses.created_at')
        .orderBy('businesses.id')
        .execute();
      return { items: rows.map(({ role, ...b }) => toDto(b, role)) };
    },
  );

  app.get(
    '/businesses/slug-check',
    {
      preHandler: app.requireAuth,
      schema: { ...secured('businesses'), querystring: SlugCheckQuery, response: { 200: SlugCheckResponse } },
    },
    async (req) => {
      const slug = req.query.slug.trim().toLowerCase();
      const valid = isValidSlug(slug);
      if (!valid) return { slug, valid, available: false };
      const taken = await app.db
        .selectFrom('businesses')
        .select('id')
        .where('slug', '=', slug)
        .executeTakeFirst();
      return { slug, valid, available: !taken };
    },
  );

  app.get(
    '/businesses/:bid',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured('businesses'), params: BusinessParams, response: { 200: BusinessDto } },
    },
    async (req) => toDto(getBusiness(req), req.memberRole!),
  );

  app.patch(
    '/businesses/:bid',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured('businesses'),
        params: BusinessParams,
        body: UpdateBusinessBody,
        response: { 200: BusinessDto },
      },
    },
    async (req) => {
      requireRole(req, ['owner']);
      const business = getBusiness(req);
      const changes = Object.fromEntries(Object.entries(req.body).filter(([, v]) => v !== undefined));
      if (Object.keys(changes).length === 0) return toDto(business, req.memberRole!);
      const row = await app.db
        .updateTable('businesses')
        .set(changes)
        .where('id', '=', business.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return toDto(row, req.memberRole!);
    },
  );

  // ───────────── locations ─────────────

  app.get(
    '/businesses/:bid/locations',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured('locations'), params: BusinessParams, response: { 200: LocationListResponse } },
    },
    async (req) => {
      const business = getBusiness(req);
      const items = await app.db
        .selectFrom('locations')
        .leftJoin('halls', (j) => j.onRef('halls.location_id', '=', 'locations.id'))
        .select(['locations.id', 'locations.name', 'locations.address'])
        .select((eb) => eb.fn.count<number>('halls.id').as('halls_count'))
        .where('locations.business_id', '=', business.id)
        .groupBy('locations.id')
        .orderBy('locations.created_at')
        .orderBy('locations.id')
        .execute();
      return { items };
    },
  );

  app.post(
    '/businesses/:bid/locations',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured('locations'),
        params: BusinessParams,
        body: CreateLocationBody,
        response: { 201: LocationDto },
      },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const row = await app.db
        .insertInto('locations')
        .values({ business_id: business.id, name: req.body.name, address: req.body.address ?? null })
        .returning(['id', 'name', 'address'])
        .executeTakeFirstOrThrow();
      return reply.status(201).send({ ...row, halls_count: 0 });
    },
  );

  app.patch(
    '/businesses/:bid/locations/:id',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured('locations'),
        params: IdParams,
        body: UpdateLocationBody,
        response: { 200: LocationDto },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      const changes = Object.fromEntries(Object.entries(req.body).filter(([, v]) => v !== undefined));
      if (Object.keys(changes).length > 0) {
        const updated = await app.db
          .updateTable('locations')
          .set(changes)
          .where('id', '=', req.params.id)
          .where('business_id', '=', business.id)
          .returning('id')
          .executeTakeFirst();
        if (!updated) throw errors.notFound('Локация не найдена');
      }
      return locationDto(app.db, business.id, req.params.id);
    },
  );

  app.delete(
    '/businesses/:bid/locations/:id',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured('locations'), params: IdParams, response: { 204: z.null() } },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      await withTx(app.db, async (trx) => {
        // Lock the tenant row so two parallel deletes cannot remove the last two locations at once.
        await trx.selectFrom('businesses').select('id').where('id', '=', business.id).forUpdate().execute();
        const loc = await locationDto(trx, business.id, req.params.id);
        if (loc.halls_count > 0) {
          throw errors.conflict('HAS_DEPENDENTS', 'В локации есть залы — сначала перенесите или удалите их');
        }
        const { n } = await trx
          .selectFrom('locations')
          .select(sql<number>`count(*)`.as('n'))
          .where('business_id', '=', business.id)
          .executeTakeFirstOrThrow();
        if (n <= 1) throw errors.conflict('HAS_DEPENDENTS', 'Нельзя удалить последнюю локацию');
        await trx
          .deleteFrom('locations')
          .where('id', '=', loc.id)
          .where('business_id', '=', business.id)
          .execute();
      });
      return reply.status(204).send(null);
    },
  );

  // ───────────── halls ─────────────

  await app.register(hallRoutes);

  // ───────────── analytics ─────────────

  app.get(
    '/businesses/:bid/analytics',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured('analytics'),
        params: BusinessParams,
        querystring: AnalyticsQuery,
        response: { 200: AnalyticsResponse },
      },
    },
    async (req) => businessAnalytics(app.db, getBusiness(req), req.query.from, req.query.to),
  );
};

export default businessRoutes;
