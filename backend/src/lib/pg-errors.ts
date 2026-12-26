import { type AppError, errors } from './errors';

interface PgError {
  code: string;
  constraint?: string;
  detail?: string;
  message: string;
}

export function isPgError(err: unknown, code?: string): err is PgError {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { code?: unknown }).code === 'string' &&
    /^[0-9A-Z]{5}$/.test((err as { code: string }).code) &&
    (code === undefined || (err as { code: string }).code === code)
  );
}

/**
 * Maps known Postgres errors to AppError (or null if unknown). Used by the global error handler;
 * call it yourself when you catch DB errors inside loops (e.g. series creation with savepoints).
 */
export function mapPgError(err: unknown): AppError | null {
  if (!isPgError(err)) return null;
  switch (err.code) {
    case '23P01': // exclusion_violation
      if (err.constraint === 'bookings_no_overlap') return errors.slotTaken();
      if (err.constraint === 'hall_working_hours_no_overlap')
        return errors.validation('Интервалы рабочего времени пересекаются');
      return errors.conflict('CONFLICT', 'Конфликт данных');
    case '23505': // unique_violation
      if (err.constraint === 'businesses_slug_key')
        return errors.conflict('SLUG_TAKEN', 'Этот адрес уже занят');
      return errors.conflict('CONFLICT', 'Такая запись уже существует', { constraint: err.constraint });
    case '23503': // foreign_key_violation
      if (err.detail?.includes('is still referenced'))
        return errors.conflict('HAS_DEPENDENTS', 'Есть связанные записи', { constraint: err.constraint });
      return errors.notFound('Связанная запись не найдена');
    case '23514': // check_violation
      return errors.validation('Недопустимое значение', { constraint: err.constraint });
    case '22003': // numeric_value_out_of_range (e.g. an int4 column overflow)
      return errors.validation('Слишком большое значение');
    case '22P02': // invalid_text_representation (e.g. bad uuid)
    case '22007': // invalid_datetime_format
    case '22008': // datetime_field_overflow
      return errors.badRequest('Некорректное значение');
    case '40001': // serialization_failure
    case '40P01': // deadlock_detected
      return errors.conflict('CONFLICT', 'Параллельное изменение, повторите запрос');
    default:
      return null;
  }
}
