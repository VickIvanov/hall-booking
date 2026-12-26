/**
 * Named counters shared across routes (unlike route-level `config.rateLimit`, whose buckets are per route):
 *  - promo:          promo-code tries per client address — the public quote AND client bookings that carry a code
 *                    draw from one budget, so a code cannot be enumerated through either route;
 *  - apiKeyFailures: failed X-Api-Key authentications per address (key guessing).
 * Keys never contain secrets (only the client address).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errors } from './errors';

export const PROMO_TRIES_PER_MINUTE = 20;
export const API_KEY_FAILURES_PER_MINUTE = 30;

export interface Limiter {
  /** Counts one use; throws 429 RATE_LIMITED when the budget is exhausted. */
  consume(req: FastifyRequest): Promise<void>;
  /** Throws 429 when the budget is already exhausted, without counting. */
  assertAvailable(req: FastifyRequest): Promise<void>;
}

export interface Limiters {
  promo: Limiter;
  apiKeyFailures: Limiter;
}

function limiter(app: FastifyInstance, name: string, max: number, message: string): Limiter {
  const check = app.createRateLimit({
    max,
    timeWindow: '1 minute',
    keyGenerator: (req: FastifyRequest) => `${name}|${req.ip}`,
  });
  const run = async (req: FastifyRequest, increment: boolean) => {
    const r = await check(req, { increment });
    if (!r.isAllowed && r.isExceeded) throw errors.rateLimited(message, r.ttlInSeconds);
  };
  return {
    consume: (req) => run(req, true),
    assertAvailable: (req) => run(req, false),
  };
}

export function createLimiters(app: FastifyInstance): Limiters {
  return {
    promo: limiter(
      app,
      'promo',
      PROMO_TRIES_PER_MINUTE,
      'Слишком много попыток ввести промокод, попробуйте через минуту',
    ),
    apiKeyFailures: limiter(
      app,
      'apikey-fail',
      API_KEY_FAILURES_PER_MINUTE,
      'Слишком много неудачных попыток авторизации',
    ),
  };
}
