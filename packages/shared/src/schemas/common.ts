import { z } from 'zod';

/** UUID (any version). */
export const Uuid = z.uuid();

/** ISO-8601 instant with offset, e.g. 2030-01-01T10:00:00Z or 2030-01-01T13:00:00+03:00. API always returns UTC with Z. */
export const IsoDateTime = z.iso.datetime({ offset: true });

/** Local calendar date YYYY-MM-DD (interpreted in the business timezone). */
export const LocalDate = z.iso.date();

/** Local wall-clock time HH:MM (00:00..23:59). */
export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Ожидается время в формате ЧЧ:ММ');

/** Local wall-clock time HH:MM where 24:00 is allowed (end of an interval). */
export const LocalTimeEnd = z
  .string()
  .regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'Ожидается время в формате ЧЧ:ММ (допускается 24:00)');

/** ISO weekday: 1 = Monday … 7 = Sunday. */
export const Weekday = z.number().int().min(1).max(7);

/** Money in integer kopecks (1 RUB = 100). */
export const Money = z.number().int().nonnegative();

/**
 * Upper bound for an hourly rate / fixed discount entered by a user: 500 000 ₽ per hour. A booking lasts at most 24 h,
 * so every computed total stays below the int4 range of the money columns (24 × 5·10⁷ = 1.2·10⁹ < 2³¹).
 */
export const MAX_PRICE_PER_HOUR = 50_000_000;
export const PriceInput = Money.max(MAX_PRICE_PER_HOUR, 'Слишком большая сумма (максимум 500 000 ₽)');

/** Percent 1..100. */
export const Percent = z.number().int().min(1).max(100);

/** Canonical E.164 phone, e.g. +79991234567. */
export const E164 = z.string().regex(/^\+[1-9]\d{6,14}$/, 'Неверный номер телефона');

/**
 * Normalizes a user-entered phone to E.164. Russian-friendly: "8 (999) 123-45-67", "9991234567",
 * "+7 999 123 45 67" → "+79991234567". Returns the input unchanged (and invalid) when it cannot be normalized.
 */
export function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+')) return `+${digits}`;
  if (digits.length === 11 && digits.startsWith('8')) return `+7${digits.slice(1)}`;
  if (digits.length === 10 && digits.startsWith('9')) return `+7${digits}`;
  if (digits.length === 11 && digits.startsWith('7')) return `+${digits}`;
  return `+${digits}`;
}

/** Phone input: accepts human formats, outputs canonical E.164. Use in request bodies. */
export const PhoneInput = z.string().min(1).transform(normalizePhone).pipe(E164);

export const NonEmptyString = z.string().trim().min(1);

/** Route params. Admin routes: /api/v1/businesses/:bid/<resource>/:id. Public routes: /api/v1/public/:slug. */
export const BusinessParams = z.object({ bid: Uuid });
export const IdParams = z.object({ bid: Uuid, id: Uuid });
export const SlugParams = z.object({ slug: z.string().min(1).max(63) });

/** Standard list envelope. */
export const listOf = <T extends z.ZodTypeAny>(item: T) => z.object({ items: z.array(item) });

/** Empty success. */
export const OkResponse = z.object({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof OkResponse>;
