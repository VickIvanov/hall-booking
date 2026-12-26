/**
 * `Idempotency-Key` for mutating external API requests (stored 24h in idempotency_keys, per API key):
 *  - first request: the key row is claimed (response_status NULL = in flight, committed so concurrent repeats see
 *    it), then the handler runs in a transaction that also locks the claim row and stores the 2xx response — the
 *    effect and its stored response commit atomically. 4xx outcomes are stored too; 5xx/unexpected errors release
 *    the key so the client can retry;
 *  - same key + same method/path/body/If-Match → the stored status + body (+ ETag) are replayed (header
 *    Idempotent-Replayed: true);
 *  - same key + different request (incl. a different If-Match precondition) → 422 IDEMPOTENCY_KEY_REUSED;
 *  - same key while the first is still running → 409 IDEMPOTENCY_IN_PROGRESS (an in-flight claim older than
 *    IN_FLIGHT_STALE_MS is considered abandoned by a crashed process and taken over).
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db, DbOrTrx, Trx } from '../../db/index';
import { sha256Hex } from '../../lib/crypto';
import { AppError, errors } from '../../lib/errors';
import { mapPgError } from '../../lib/pg-errors';
import { withTx } from '../../lib/tx';

export const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;
export const IN_FLIGHT_STALE_MS = 60_000;
const MAX_KEY_LENGTH = 255;

/** JSON with object keys sorted recursively → equal requests hash equally regardless of key order. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export interface HandlerResult {
  status: number;
  body: unknown;
}

interface Ctx {
  db: Db;
  now: Date;
  businessId: string;
  apiKeyId: string;
}

function readKey(req: FastifyRequest): string | null {
  const raw = req.headers['idempotency-key'];
  const key = Array.isArray(raw) ? raw[0] : raw;
  if (key === undefined) return null;
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) {
    throw errors.badRequest(`Idempotency-Key должен быть от 1 до ${MAX_KEY_LENGTH} символов`);
  }
  return key;
}

function errorResponse(err: AppError): HandlerResult {
  return { status: err.statusCode, body: err.toBody() };
}

/**
 * Runs `handler` under Idempotency-Key semantics (or plainly when the header is absent) and sends the reply.
 * The handler must not send itself; it does its writes in the given transaction and returns { status, body } or throws.
 */
export async function withIdempotency(
  ctx: Ctx,
  req: FastifyRequest,
  reply: FastifyReply,
  handler: (trx: Trx) => Promise<HandlerResult>,
): Promise<FastifyReply> {
  const key = readKey(req);
  if (key === null) {
    const r = await withTx(ctx.db, handler);
    return reply.status(r.status).send(r.body);
  }
  const method = req.method;
  const path = req.url.split('?')[0] ?? req.url;
  // The precondition is part of the request: a retry with a corrected If-Match is a different request (→ 422), not
  // a replay of the stored 409.
  const ifMatch = req.headers['if-match'];
  const requestHash = sha256Hex(
    canonicalJson({ method, path, body: req.body ?? null, if_match: ifMatch === '' ? undefined : ifMatch }),
  );

  let claimId: string | null = null;
  for (let attempt = 0; attempt < 3 && claimId === null; attempt += 1) {
    const inserted = await ctx.db
      .insertInto('idempotency_keys')
      .values({
        business_id: ctx.businessId,
        api_key_id: ctx.apiKeyId,
        key,
        method,
        path,
        request_hash: requestHash,
        created_at: ctx.now,
        expires_at: new Date(ctx.now.getTime() + IDEMPOTENCY_TTL_MS),
      })
      .onConflict((oc) => oc.columns(['api_key_id', 'key']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted) {
      claimId = inserted.id;
      break;
    }
    const existing = await ctx.db
      .selectFrom('idempotency_keys')
      .selectAll()
      .where('api_key_id', '=', ctx.apiKeyId)
      .where('key', '=', key)
      .executeTakeFirst();
    if (!existing) continue; // released concurrently → claim again
    const abandoned =
      existing.response_status === null &&
      ctx.now.getTime() - existing.created_at.getTime() > IN_FLIGHT_STALE_MS;
    if (existing.expires_at <= ctx.now || abandoned) {
      await ctx.db
        .deleteFrom('idempotency_keys')
        .where('id', '=', existing.id)
        // Re-check in SQL so a concurrent takeover / completion is not deleted (no Date equality: pg has µs).
        .where((eb) =>
          eb.or([
            eb('expires_at', '<=', ctx.now),
            eb.and([
              eb('response_status', 'is', null),
              eb('created_at', '<', new Date(ctx.now.getTime() - IN_FLIGHT_STALE_MS)),
            ]),
          ]),
        )
        .execute();
      continue;
    }
    if (existing.request_hash !== requestHash) {
      throw errors.unprocessable(
        'IDEMPOTENCY_KEY_REUSED',
        'Этот Idempotency-Key уже использован для другого запроса',
      );
    }
    if (existing.response_status === null) {
      throw errors.conflict('IDEMPOTENCY_IN_PROGRESS', 'Запрос с этим Idempotency-Key ещё выполняется');
    }
    reply.header('Idempotent-Replayed', 'true');
    if (existing.response_etag) reply.header('etag', existing.response_etag);
    return reply.status(existing.response_status).send(existing.response_body);
  }
  if (claimId === null) throw errors.conflict('IDEMPOTENCY_IN_PROGRESS', 'Повторите запрос');

  const claimed = claimId;
  let result: HandlerResult;
  try {
    result = await withTx(ctx.db, async (trx) => {
      // Lock our claim: a concurrent "abandoned claim" takeover must wait for us and then see the stored response.
      const claim = await trx
        .selectFrom('idempotency_keys')
        .select(['id', 'response_status'])
        .where('id', '=', claimed)
        .forUpdate()
        .executeTakeFirst();
      if (!claim || claim.response_status !== null) {
        throw errors.conflict(
          'IDEMPOTENCY_IN_PROGRESS',
          'Запрос с этим Idempotency-Key уже обработан другим вызовом',
        );
      }
      const r = await handler(trx);
      await store(trx, claimed, r, reply);
      return r;
    });
  } catch (err) {
    const known = err instanceof AppError ? err : mapPgError(err);
    if (known && known.statusCode < 500) {
      await store(ctx.db, claimId, errorResponse(known));
    } else {
      await ctx.db.deleteFrom('idempotency_keys').where('id', '=', claimId).execute();
    }
    throw err;
  }
  return reply.status(result.status).send(result.body);
}

/** Stores the response (and the headers a client chains on, i.e. ETag) for replays. */
async function store(db: DbOrTrx, id: string, r: HandlerResult, reply?: FastifyReply): Promise<void> {
  const etag = reply?.getHeader('etag');
  await db
    .updateTable('idempotency_keys')
    .set({
      response_status: r.status,
      response_body: JSON.stringify(r.body ?? null),
      response_etag: typeof etag === 'string' ? etag : null,
    })
    .where('id', '=', id)
    .execute();
}
