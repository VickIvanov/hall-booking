/**
 * Quote = price of a hypothetical booking. Uses exactly the same loader, promo validation and engine as booking
 * creation (modules/pricing/engine.ts), so the quoted total equals the price stored when the booking is made.
 * Does not check availability / working hours (that happens when booking).
 */
import { MAX_PRICED_MINUTES, type PromoProblem, type QuoteResponse } from '@hb/shared';
import type { DbOrTrx } from '../../db/index';
import type { Business, PromoCode } from '../../db/types';
import { AppError, errors } from '../../lib/errors';
import { findValidPromo, loadPricingData, priceFor, toPricingPromo } from './engine';

export interface QuoteInput {
  hall_id: string;
  starts_at: string;
  ends_at: string;
  promo_code?: string | undefined;
}

export async function quote(
  db: DbOrTrx,
  business: Pick<Business, 'id' | 'timezone'>,
  input: QuoteInput,
  opts: { now: Date; activeHallsOnly: boolean },
): Promise<QuoteResponse> {
  const start = new Date(input.starts_at);
  const end = new Date(input.ends_at);
  if (end.getTime() <= start.getTime())
    throw errors.validation('Конец бронирования должен быть позже начала', [
      { path: ['ends_at'], message: 'ends_at <= starts_at' },
    ]);
  if (
    start.getUTCSeconds() !== 0 ||
    start.getUTCMilliseconds() !== 0 ||
    end.getUTCSeconds() !== 0 ||
    end.getUTCMilliseconds() !== 0
  )
    throw errors.validation('Время должно быть кратно минуте');
  const durationMin = (end.getTime() - start.getTime()) / 60_000;
  if (durationMin > MAX_PRICED_MINUTES)
    throw errors.unprocessable('INVALID_DURATION', 'Слишком длинное бронирование', {
      max_minutes: MAX_PRICED_MINUTES,
    });

  let hallQuery = db
    .selectFrom('halls')
    .select(['id', 'base_price_per_hour'])
    .where('business_id', '=', business.id)
    .where('id', '=', input.hall_id);
  if (opts.activeHallsOnly) hallQuery = hallQuery.where('is_active', '=', true);
  const hall = await hallQuery.executeTakeFirst();
  if (!hall) throw errors.notFound('Зал не найден');

  let promo: PromoCode | null = null;
  let promoError: string | null = null;
  let promoErrorReason: PromoProblem | null = null;
  if (input.promo_code) {
    try {
      promo = await findValidPromo(db, business.id, input.promo_code, opts.now);
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'PROMO_INVALID') throw err;
      promoError = err.message;
      promoErrorReason = (err.details as { reason?: PromoProblem } | undefined)?.reason ?? null;
    }
  }

  const data = await loadPricingData(db, business.id);
  const breakdown = priceFor(business.timezone, hall, start, end, data, promo ? toPricingPromo(promo) : null);
  return {
    hall_id: hall.id,
    starts_at: start.toISOString(),
    ends_at: end.toISOString(),
    duration_min: durationMin,
    breakdown,
    total: breakdown.total,
    promo_error: promoError,
    promo_error_reason: promoErrorReason,
  };
}
