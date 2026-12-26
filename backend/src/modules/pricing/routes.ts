import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  BusinessParams,
  CreateDurationDiscountBody,
  CreatePriceRuleBody,
  CreatePromoCodeBody,
  DurationDiscountDto,
  DurationDiscountListResponse,
  hmToMinutes,
  IdParams,
  PriceRuleDto,
  PriceRuleListQuery,
  PriceRuleListResponse,
  PromoCodeDto,
  PromoCodeListResponse,
  QuoteBody,
  QuoteResponse,
  SlugParams,
  UpdateDurationDiscountBody,
  UpdatePriceRuleBody,
  UpdatePromoCodeBody,
} from '@hb/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import type { DbOrTrx } from '../../db/index';
import { PROMO_TRIES_PER_MINUTE } from '../../lib/limiters';
import { getBusiness } from '../../lib/business-guard';
import { errors } from '../../lib/errors';
import { assertOwnedId } from '../../lib/owned';
import { isPgError } from '../../lib/pg-errors';
import { loadBusinessBySlug } from '../businesses/lookup';
import { toDurationDiscountDto, toPriceRuleDto, toPromoCodeDto } from './mappers';
import { quote } from './quote';

/**
 * Pricing (prefix /api/v1):
 *  GET|POST /businesses/:bid/price-rules, PATCH|DELETE /businesses/:bid/price-rules/:id
 *    GET ?hall_id= → rules that apply to that hall (its own + general ones)
 *  GET|POST /businesses/:bid/duration-discounts, PATCH|DELETE /businesses/:bid/duration-discounts/:id
 *  GET|POST /businesses/:bid/promo-codes, PATCH|DELETE /businesses/:bid/promo-codes/:id
 *  POST /businesses/:bid/quote, POST /public/:slug/quote   QuoteBody → QuoteResponse
 * Any member (owner/admin) manages pricing. Foreign/unknown ids (incl. hall_id in bodies) → 404. DELETE → 204.
 */

const secured = { security: [{ bearer: [] }], tags: ['pricing'] };
const NoContent = z.null().describe('No content');

/** hall_id from a request body must be a hall of this business (null = all halls). */
async function assertHall(db: DbOrTrx, businessId: string, hallId: string | null | undefined): Promise<void> {
  if (!hallId) return;
  const hall = await db
    .selectFrom('halls')
    .select('id')
    .where('id', '=', hallId)
    .where('business_id', '=', businessId)
    .executeTakeFirst();
  if (!hall) throw errors.notFound('Зал не найден');
}

const isDuplicatePromo = (err: unknown) =>
  isPgError(err, '23505') && err.constraint === 'promo_codes_business_code_uidx';
const duplicatePromo = () => errors.conflict('CONFLICT', 'Промокод с таким кодом уже существует');

const invalid = (field: string, message: string, detail: string) =>
  errors.validation(message, [{ path: [field], message: detail }]);

/** Drops undefined keys so PATCH bodies only touch what was sent. */
function defined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Public quote: a generous budget for price previews per client address (see TRUST_PROXY). Quotes that try a promo
 * code also draw from the shared per-address promo budget (app.limiters.promo, also used by client bookings): the
 * answer reveals whether a code exists, so codes must not be enumerable through either route.
 */
export const PUBLIC_QUOTE_MAX = 120;
export const PUBLIC_PROMO_QUOTE_MAX = PROMO_TRIES_PER_MINUTE;
const publicQuoteRateLimit = {
  timeWindow: '1 minute',
  max: PUBLIC_QUOTE_MAX,
  keyGenerator: (req: { ip: string }) => req.ip,
};

const pricingRoutes: FastifyPluginAsyncZod = async (app) => {
  // ───────────── price rules ─────────────

  const findRule = async (businessId: string, id: string) => {
    const row = await app.db
      .selectFrom('price_rules')
      .selectAll()
      .where('id', '=', id)
      .where('business_id', '=', businessId)
      .executeTakeFirst();
    if (!row) throw errors.notFound('Правило не найдено');
    return row;
  };

  app.get(
    '/businesses/:bid/price-rules',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured,
        params: BusinessParams,
        querystring: PriceRuleListQuery,
        response: { 200: PriceRuleListResponse },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      let q = app.db.selectFrom('price_rules').selectAll().where('business_id', '=', business.id);
      const hallId = req.query.hall_id;
      await assertOwnedId(app.db, 'halls', business.id, hallId);
      if (hallId) q = q.where((eb) => eb.or([eb('hall_id', '=', hallId), eb('hall_id', 'is', null)]));
      const rows = await q
        .orderBy(sql`hall_id nulls first`)
        .orderBy('priority', 'desc')
        .orderBy('time_from')
        .orderBy('id')
        .execute();
      return { items: rows.map(toPriceRuleDto) };
    },
  );

  app.post(
    '/businesses/:bid/price-rules',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured,
        params: BusinessParams,
        body: CreatePriceRuleBody,
        response: { 201: PriceRuleDto },
      },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const b = req.body;
      await assertHall(app.db, business.id, b.hall_id);
      const row = await app.db
        .insertInto('price_rules')
        .values({
          business_id: business.id,
          hall_id: b.hall_id,
          name: b.name ?? null,
          weekdays: b.weekdays,
          time_from: b.time_from,
          time_to: b.time_to,
          price_per_hour: b.price_per_hour,
          priority: b.priority,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return reply.status(201).send(toPriceRuleDto(row));
    },
  );

  app.patch(
    '/businesses/:bid/price-rules/:id',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: IdParams, body: UpdatePriceRuleBody, response: { 200: PriceRuleDto } },
    },
    async (req) => {
      const business = getBusiness(req);
      const existing = await findRule(business.id, req.params.id);
      const changes = defined(req.body);
      const merged = { ...toPriceRuleDto(existing), ...changes };
      // time_to < time_from = a night tariff across midnight (see CreatePriceRuleBody); only an empty one is invalid.
      if (hmToMinutes(merged.time_to) === hmToMinutes(merged.time_from))
        throw invalid('time_to', 'Начало и конец интервала совпадают', 'time_to = time_from');
      if (changes.hall_id !== undefined) await assertHall(app.db, business.id, changes.hall_id);
      if (Object.keys(changes).length === 0) return toPriceRuleDto(existing);
      const row = await app.db
        .updateTable('price_rules')
        .set(changes)
        .where('id', '=', existing.id)
        .where('business_id', '=', business.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return toPriceRuleDto(row);
    },
  );

  app.delete(
    '/businesses/:bid/price-rules/:id',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: IdParams, response: { 204: NoContent } },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const res = await app.db
        .deleteFrom('price_rules')
        .where('id', '=', req.params.id)
        .where('business_id', '=', business.id)
        .executeTakeFirst();
      if (Number(res.numDeletedRows) === 0) throw errors.notFound('Правило не найдено');
      return reply.status(204).send(null);
    },
  );

  // ───────────── duration discounts ─────────────

  const findDiscount = async (businessId: string, id: string) => {
    const row = await app.db
      .selectFrom('duration_discounts')
      .selectAll()
      .where('id', '=', id)
      .where('business_id', '=', businessId)
      .executeTakeFirst();
    if (!row) throw errors.notFound('Скидка не найдена');
    return row;
  };

  app.get(
    '/businesses/:bid/duration-discounts',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: BusinessParams, response: { 200: DurationDiscountListResponse } },
    },
    async (req) => {
      const business = getBusiness(req);
      const rows = await app.db
        .selectFrom('duration_discounts')
        .selectAll()
        .where('business_id', '=', business.id)
        .orderBy(sql`hall_id nulls first`)
        .orderBy('min_duration_min')
        .orderBy('id')
        .execute();
      return { items: rows.map(toDurationDiscountDto) };
    },
  );

  app.post(
    '/businesses/:bid/duration-discounts',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured,
        params: BusinessParams,
        body: CreateDurationDiscountBody,
        response: { 201: DurationDiscountDto },
      },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      await assertHall(app.db, business.id, req.body.hall_id);
      const row = await app.db
        .insertInto('duration_discounts')
        .values({
          business_id: business.id,
          hall_id: req.body.hall_id,
          min_duration_min: req.body.min_duration_min,
          percent: req.body.percent,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return reply.status(201).send(toDurationDiscountDto(row));
    },
  );

  app.patch(
    '/businesses/:bid/duration-discounts/:id',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured,
        params: IdParams,
        body: UpdateDurationDiscountBody,
        response: { 200: DurationDiscountDto },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      const existing = await findDiscount(business.id, req.params.id);
      const changes = defined(req.body);
      if (changes.hall_id !== undefined) await assertHall(app.db, business.id, changes.hall_id);
      if (Object.keys(changes).length === 0) return toDurationDiscountDto(existing);
      const row = await app.db
        .updateTable('duration_discounts')
        .set(changes)
        .where('id', '=', existing.id)
        .where('business_id', '=', business.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return toDurationDiscountDto(row);
    },
  );

  app.delete(
    '/businesses/:bid/duration-discounts/:id',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: IdParams, response: { 204: NoContent } },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const res = await app.db
        .deleteFrom('duration_discounts')
        .where('id', '=', req.params.id)
        .where('business_id', '=', business.id)
        .executeTakeFirst();
      if (Number(res.numDeletedRows) === 0) throw errors.notFound('Скидка не найдена');
      return reply.status(204).send(null);
    },
  );

  // ───────────── promo codes ─────────────

  app.get(
    '/businesses/:bid/promo-codes',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: BusinessParams, response: { 200: PromoCodeListResponse } },
    },
    async (req) => {
      const business = getBusiness(req);
      const rows = await app.db
        .selectFrom('promo_codes')
        .selectAll()
        .where('business_id', '=', business.id)
        .orderBy('created_at', 'desc')
        .orderBy('id')
        .execute();
      return { items: rows.map(toPromoCodeDto) };
    },
  );

  app.post(
    '/businesses/:bid/promo-codes',
    {
      preHandler: app.requireBusiness,
      schema: {
        ...secured,
        params: BusinessParams,
        body: CreatePromoCodeBody,
        response: { 201: PromoCodeDto },
      },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      const b = req.body;
      if (b.valid_from && b.valid_to && Date.parse(b.valid_to) <= Date.parse(b.valid_from))
        throw invalid('valid_to', 'Дата окончания должна быть позже даты начала', 'valid_to <= valid_from');
      try {
        const row = await app.db
          .insertInto('promo_codes')
          .values({
            business_id: business.id,
            code: b.code,
            percent: b.percent ?? null,
            amount: b.amount ?? null,
            valid_from: b.valid_from ?? null,
            valid_to: b.valid_to ?? null,
            max_uses: b.max_uses ?? null,
            is_active: b.is_active ?? true,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        return reply.status(201).send(toPromoCodeDto(row));
      } catch (err) {
        if (isDuplicatePromo(err)) throw duplicatePromo();
        throw err;
      }
    },
  );

  app.patch(
    '/businesses/:bid/promo-codes/:id',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: IdParams, body: UpdatePromoCodeBody, response: { 200: PromoCodeDto } },
    },
    async (req) => {
      const business = getBusiness(req);
      const existing = await app.db
        .selectFrom('promo_codes')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('business_id', '=', business.id)
        .executeTakeFirst();
      if (!existing) throw errors.notFound('Промокод не найден');
      const changes = defined(req.body);
      // Switching the discount kind: setting one side clears the other unless both were sent.
      if (changes.percent != null && changes.amount === undefined) changes.amount = null;
      if (changes.amount != null && changes.percent === undefined) changes.percent = null;
      const merged = { ...toPromoCodeDto(existing), ...changes };
      if ((merged.percent == null) === (merged.amount == null))
        throw invalid(
          'percent',
          'Укажите либо процент, либо сумму скидки',
          'exactly one of percent / amount',
        );
      if (
        merged.valid_from &&
        merged.valid_to &&
        Date.parse(merged.valid_to) <= Date.parse(merged.valid_from)
      )
        throw invalid('valid_to', 'Дата окончания должна быть позже даты начала', 'valid_to <= valid_from');
      if (merged.max_uses != null && merged.max_uses < existing.used_count)
        throw invalid(
          'max_uses',
          `Промокод уже использован ${existing.used_count} раз — лимит не может быть меньше`,
          'max_uses < used_count',
        );
      if (Object.keys(changes).length === 0) return toPromoCodeDto(existing);
      try {
        const row = await app.db
          .updateTable('promo_codes')
          .set(changes)
          .where('id', '=', existing.id)
          .where('business_id', '=', business.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        return toPromoCodeDto(row);
      } catch (err) {
        if (isDuplicatePromo(err)) throw duplicatePromo();
        throw err;
      }
    },
  );

  app.delete(
    '/businesses/:bid/promo-codes/:id',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: IdParams, response: { 204: NoContent } },
    },
    async (req, reply) => {
      const business = getBusiness(req);
      // Bookings keep their stored price breakdown; their promo_code_id is set to NULL by the FK.
      const res = await app.db
        .deleteFrom('promo_codes')
        .where('id', '=', req.params.id)
        .where('business_id', '=', business.id)
        .executeTakeFirst();
      if (Number(res.numDeletedRows) === 0) throw errors.notFound('Промокод не найден');
      return reply.status(204).send(null);
    },
  );

  // ───────────── quotes ─────────────

  app.post(
    '/businesses/:bid/quote',
    {
      preHandler: app.requireBusiness,
      schema: { ...secured, params: BusinessParams, body: QuoteBody, response: { 200: QuoteResponse } },
    },
    async (req) =>
      quote(app.db, getBusiness(req), req.body, { now: app.clock.now(), activeHallsOnly: false }),
  );

  app.post(
    '/public/:slug/quote',
    {
      config: { rateLimit: publicQuoteRateLimit },
      schema: { tags: ['public'], params: SlugParams, body: QuoteBody, response: { 200: QuoteResponse } },
    },
    async (req) => {
      if (req.body.promo_code) await app.limiters.promo.consume(req);
      const business = await loadBusinessBySlug(app.db, req.params.slug);
      return quote(app.db, business, req.body, { now: app.clock.now(), activeHallsOnly: true });
    },
  );
};

export default pricingRoutes;
