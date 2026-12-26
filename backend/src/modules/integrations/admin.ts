/**
 * Admin side of integrations (business-scoped, membership checked by app.requireBusiness):
 * webhook endpoints (+ secret reveal / rotate), deliveries log + manual retry, inbound events log, API keys.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  ApiKeyDto,
  ApiKeyListResponse,
  BusinessParams,
  CreateApiKeyBody,
  CreateApiKeyResponse,
  CreateEndpointBody,
  DeliveryListQuery,
  DeliveryListResponse,
  EndpointWithSecretDto,
  IdParams,
  InboundEventListQuery,
  InboundEventListResponse,
  IntegrationEndpointDto,
  IntegrationEndpointListResponse,
  UpdateEndpointBody,
  WebhookDeliveryDetailDto,
  WebhookDeliveryDto,
} from '@hb/shared';
import { webhookUrlPolicy } from '../../config';
import type { Db } from '../../db/index';
import { getBusiness, ownerOnly } from '../../lib/business-guard';
import { newApiKey, newWebhookSecret, sha256Hex } from '../../lib/crypto';
import { errors } from '../../lib/errors';
import { assertOwnedId } from '../../lib/owned';
import { withTx } from '../../lib/tx';
import { webhookUrlProblem } from '../../lib/url-guard';
import { requireUser } from '../../lib/auth';
import { toApiKeyDto, toDeliveryDto, toEndpointDto, toInboundEventDto } from './dto';
import { PAUSED_UNTIL } from './delivery';
import { buildWebhookPayload } from './payload';

const tags = ['integrations'];
const security = [{ bearer: [] }];

async function loadEndpoint(db: Db, businessId: string, id: string) {
  const row = await db
    .selectFrom('integration_endpoints')
    .selectAll()
    .where('id', '=', id)
    .where('business_id', '=', businessId)
    .executeTakeFirst();
  if (!row) throw errors.notFound('Интеграция не найдена');
  return row;
}

function deliveriesQuery(db: Db, businessId: string) {
  return db
    .selectFrom('webhook_deliveries as d')
    .innerJoin('integration_endpoints as e', 'e.id', 'd.endpoint_id')
    .select([
      'd.id',
      'd.endpoint_id',
      'e.name as endpoint_name',
      'd.event_id',
      'd.event_type',
      'd.aggregate_id',
      'd.status',
      'd.attempts',
      'd.total_attempts',
      'd.manual_retries',
      'd.next_attempt_at',
      'd.last_attempt_at',
      'd.last_status_code',
      'd.last_error',
      'd.delivered_at',
      'd.created_at',
    ])
    .where('d.business_id', '=', businessId);
}

export const integrationAdminRoutes: FastifyPluginAsyncZod = async (app) => {
  // Secrets, API keys and outbound targets: owner only.
  const preHandler = [app.requireBusiness, ownerOnly];
  /** SSRF guard on create / update (the worker re-checks resolved addresses before every send). */
  const assertUrlAllowed = (url: string) => {
    const problem = webhookUrlProblem(url, webhookUrlPolicy(app.config));
    if (problem) throw errors.validation(problem, [{ path: '/url', message: problem }]);
  };
  const base = '/businesses/:bid/integrations';

  // ───────────── endpoints ─────────────
  app.get(
    `${base}/endpoints`,
    {
      preHandler,
      schema: {
        tags,
        security,
        params: BusinessParams,
        response: { 200: IntegrationEndpointListResponse },
      },
    },
    async (req) => {
      const rows = await app.db
        .selectFrom('integration_endpoints')
        .selectAll()
        .where('business_id', '=', getBusiness(req).id)
        .orderBy('created_at')
        .execute();
      return { items: rows.map((r) => toEndpointDto(r, app.config)) };
    },
  );

  app.post(
    `${base}/endpoints`,
    {
      preHandler,
      schema: {
        tags,
        security,
        summary: 'Создать webhook endpoint (секрет показывается в ответе)',
        params: BusinessParams,
        body: CreateEndpointBody,
        response: { 201: EndpointWithSecretDto },
      },
    },
    async (req, reply) => {
      assertUrlAllowed(req.body.url);
      const row = await app.db
        .insertInto('integration_endpoints')
        .values({
          business_id: getBusiness(req).id,
          name: req.body.name,
          url: req.body.url,
          secret: newWebhookSecret(),
          event_types: [...new Set(req.body.event_types)],
          is_active: req.body.is_active,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return reply.status(201).send({ ...toEndpointDto(row, app.config), secret: row.secret });
    },
  );

  app.patch(
    `${base}/endpoints/:id`,
    {
      preHandler,
      schema: {
        tags,
        security,
        params: IdParams,
        body: UpdateEndpointBody,
        response: { 200: IntegrationEndpointDto },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      await loadEndpoint(app.db, business.id, req.params.id);
      const b = req.body;
      if (b.url !== undefined) assertUrlAllowed(b.url);
      const set = {
        ...(b.name !== undefined && { name: b.name }),
        ...(b.url !== undefined && { url: b.url }),
        ...(b.event_types !== undefined && { event_types: [...new Set(b.event_types)] }),
        ...(b.is_active !== undefined && { is_active: b.is_active }),
      };
      if (Object.keys(set).length === 0) {
        return toEndpointDto(await loadEndpoint(app.db, business.id, req.params.id), app.config);
      }
      // Pausing / resuming parks / un-parks the endpoint's waiting deliveries (DB trigger, migration 003).
      const row = await app.db
        .updateTable('integration_endpoints')
        .set(set)
        .where('id', '=', req.params.id)
        .where('business_id', '=', business.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return toEndpointDto(row, app.config);
    },
  );

  app.delete(
    `${base}/endpoints/:id`,
    { preHandler, schema: { tags, security, params: IdParams } },
    async (req, reply) => {
      const res = await app.db
        .deleteFrom('integration_endpoints')
        .where('id', '=', req.params.id)
        .where('business_id', '=', getBusiness(req).id)
        .executeTakeFirst();
      if (Number(res.numDeletedRows) === 0) throw errors.notFound('Интеграция не найдена');
      return reply.status(204).send();
    },
  );

  app.get(
    `${base}/endpoints/:id/secret`,
    {
      preHandler,
      schema: {
        tags,
        security,
        summary: 'Показать секрет подписи',
        params: IdParams,
        response: { 200: EndpointWithSecretDto },
      },
    },
    async (req) => {
      const row = await loadEndpoint(app.db, getBusiness(req).id, req.params.id);
      return { ...toEndpointDto(row, app.config), secret: row.secret };
    },
  );

  app.post(
    `${base}/endpoints/:id/rotate-secret`,
    {
      preHandler,
      schema: {
        tags,
        security,
        summary: 'Сгенерировать новый секрет (старый перестаёт действовать сразу)',
        params: IdParams,
        response: { 200: EndpointWithSecretDto },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      await loadEndpoint(app.db, business.id, req.params.id);
      const row = await app.db
        .updateTable('integration_endpoints')
        .set({ secret: newWebhookSecret() })
        .where('id', '=', req.params.id)
        .where('business_id', '=', business.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { ...toEndpointDto(row, app.config), secret: row.secret };
    },
  );

  // ───────────── deliveries ─────────────
  app.get(
    `${base}/deliveries`,
    {
      preHandler,
      schema: {
        tags,
        security,
        summary: 'Журнал доставок вебхуков (новые сверху; курсор before = created_at последней записи)',
        params: BusinessParams,
        querystring: DeliveryListQuery,
        response: { 200: DeliveryListResponse },
      },
    },
    async (req) => {
      const q = req.query;
      const bid = getBusiness(req).id;
      await assertOwnedId(app.db, 'integration_endpoints', bid, q.endpoint_id);
      await assertOwnedId(app.db, 'bookings', bid, q.booking_id);
      let query = deliveriesQuery(app.db, bid);
      if (q.endpoint_id) query = query.where('d.endpoint_id', '=', q.endpoint_id);
      if (q.status) query = query.where('d.status', '=', q.status);
      if (q.booking_id) query = query.where('d.aggregate_id', '=', q.booking_id);
      if (q.before) query = query.where('d.created_at', '<', new Date(q.before));
      const rows = await query
        .orderBy('d.created_at', 'desc')
        .orderBy('d.event_seq', 'desc')
        .limit(q.limit)
        .execute();
      return { items: rows.map(toDeliveryDto) };
    },
  );

  app.get(
    `${base}/deliveries/:id`,
    {
      preHandler,
      schema: { tags, security, params: IdParams, response: { 200: WebhookDeliveryDetailDto } },
    },
    async (req) => {
      const row = await deliveriesQuery(app.db, getBusiness(req).id)
        .innerJoin('outbox_events as o', 'o.id', 'd.event_id')
        .select(['o.business_id', 'o.type', 'o.source', 'o.payload', 'o.created_at as event_created_at'])
        .where('d.id', '=', req.params.id)
        .executeTakeFirst();
      if (!row) throw errors.notFound('Доставка не найдена');
      return {
        ...toDeliveryDto(row),
        payload: buildWebhookPayload({
          id: row.event_id,
          business_id: row.business_id,
          type: row.type,
          source: row.source,
          payload: row.payload,
          created_at: row.event_created_at,
        }),
      };
    },
  );

  app.post(
    `${base}/deliveries/:id/retry`,
    {
      preHandler,
      schema: {
        tags,
        security,
        summary:
          'Повторить доставку сейчас (dead/failed/pending → pending, новый бюджет попыток; total_attempts и последняя ошибка сохраняются; в процессе → 409)',
        params: IdParams,
        response: { 200: WebhookDeliveryDto },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      const current = await deliveriesQuery(app.db, business.id)
        .where('d.id', '=', req.params.id)
        .executeTakeFirst();
      if (!current) throw errors.notFound('Доставка не найдена');
      if (current.status === 'delivered') {
        throw errors.conflict('INVALID_TRANSITION', 'Доставка уже выполнена', { status: current.status });
      }
      const now = app.clock.now();
      await withTx(app.db, async (trx) => {
        // FOR SHARE: a concurrent pause / resume waits for this retry to commit, so its trigger re-parks or
        // un-parks the row — the is_active read below cannot go stale before the write lands.
        const endpoint = await trx
          .selectFrom('integration_endpoints')
          .select('is_active')
          .where('id', '=', current.endpoint_id)
          .where('business_id', '=', business.id)
          .forShare()
          .executeTakeFirstOrThrow();
        // A fresh retry budget; marked as a replay (X-Webhook-Replay: 1): it may reach the consumer after newer
        // events of the same booking, which consumers resolve by booking.version. Never while an attempt is in
        // flight — a second concurrent send would race the first one's outcome. The claim is cleared: a worker
        // whose (expired) lease predates this retry can no longer record its outcome over it.
        // History stays: total_attempts and the last response / error are kept (shown as «до повтора»).
        const res = await trx
          .updateTable('webhook_deliveries')
          .set((eb) => ({
            status: 'pending',
            // Paused endpoint: parked until it is resumed (then sent right away).
            next_attempt_at: endpoint.is_active ? now : PAUSED_UNTIL,
            attempts: 0,
            manual_retries: eb('manual_retries', '+', 1),
            replay: true,
            claim_id: null,
            locked_until: null,
          }))
          .where('id', '=', current.id)
          .where('business_id', '=', business.id)
          .where('status', '!=', 'delivered')
          .where((eb) => eb.or([eb('locked_until', 'is', null), eb('locked_until', '<=', now)]))
          .executeTakeFirst();
        if (Number(res.numUpdatedRows) === 0) {
          throw errors.conflict('IN_FLIGHT', 'Доставка сейчас выполняется, повторите позже');
        }
      });
      const row = await deliveriesQuery(app.db, business.id)
        .where('d.id', '=', current.id)
        .executeTakeFirstOrThrow();
      return toDeliveryDto(row);
    },
  );

  // ───────────── inbound log ─────────────
  app.get(
    `${base}/inbound-events`,
    {
      preHandler,
      schema: {
        tags,
        security,
        params: BusinessParams,
        querystring: InboundEventListQuery,
        response: { 200: InboundEventListResponse },
      },
    },
    async (req) => {
      await assertOwnedId(app.db, 'integration_endpoints', getBusiness(req).id, req.query.endpoint_id);
      let query = app.db
        .selectFrom('inbound_events')
        .select([
          'id',
          'endpoint_id',
          'event_id',
          'type',
          'booking_id',
          'result_status',
          'result_body',
          'payload',
          'received_at',
          'duplicate_count',
          'last_duplicate_at',
        ])
        .where('business_id', '=', getBusiness(req).id);
      if (req.query.endpoint_id) query = query.where('endpoint_id', '=', req.query.endpoint_id);
      const rows = await query.orderBy('received_at', 'desc').limit(req.query.limit).execute();
      return { items: rows.map(toInboundEventDto) };
    },
  );

  // ───────────── API keys ─────────────
  app.get(
    `${base}/api-keys`,
    { preHandler, schema: { tags, security, params: BusinessParams, response: { 200: ApiKeyListResponse } } },
    async (req) => {
      const rows = await app.db
        .selectFrom('api_keys')
        .select(['id', 'name', 'key_prefix', 'created_at', 'last_used_at', 'revoked_at'])
        .where('business_id', '=', getBusiness(req).id)
        .orderBy('created_at', 'desc')
        .execute();
      return { items: rows.map(toApiKeyDto) };
    },
  );

  app.post(
    `${base}/api-keys`,
    {
      preHandler,
      schema: {
        tags,
        security,
        summary: 'Создать API-ключ (значение показывается один раз, хранится только sha256)',
        params: BusinessParams,
        body: CreateApiKeyBody,
        response: { 201: CreateApiKeyResponse },
      },
    },
    async (req, reply) => {
      const key = newApiKey();
      const row = await app.db
        .insertInto('api_keys')
        .values({
          business_id: getBusiness(req).id,
          name: req.body.name,
          key_prefix: key.slice(0, 8),
          key_hash: sha256Hex(key),
          created_by: requireUser(req).id,
        })
        .returning(['id', 'name', 'key_prefix', 'created_at', 'last_used_at', 'revoked_at'])
        .executeTakeFirstOrThrow();
      return reply.status(201).send({ api_key: toApiKeyDto(row), key });
    },
  );

  app.post(
    `${base}/api-keys/:id/revoke`,
    {
      preHandler,
      schema: {
        tags,
        security,
        params: IdParams,
        response: { 200: ApiKeyDto },
      },
    },
    async (req) => {
      const business = getBusiness(req);
      const existing = await app.db
        .selectFrom('api_keys')
        .select(['id', 'revoked_at'])
        .where('id', '=', req.params.id)
        .where('business_id', '=', business.id)
        .executeTakeFirst();
      if (!existing) throw errors.notFound('Ключ не найден');
      const row = await app.db
        .updateTable('api_keys')
        .set({ revoked_at: existing.revoked_at ?? app.clock.now() })
        .where('id', '=', existing.id)
        .where('business_id', '=', business.id)
        .returning(['id', 'name', 'key_prefix', 'created_at', 'last_used_at', 'revoked_at'])
        .executeTakeFirstOrThrow();
      return toApiKeyDto(row);
    },
  );
};
