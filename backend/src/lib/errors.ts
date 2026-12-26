import type { ErrorCode, ErrorResponse } from '@hb/shared';

/** Throw anywhere in a request; the error handler renders `{ error: { code, message, details? } }`. */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }

  /** The uniform error body: `{ error: { code, message, details? } }`. */
  toBody(): ErrorResponse {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details !== undefined && { details: this.details }),
      },
    };
  }
}

export const errors = {
  badRequest: (message = 'Некорректный запрос', details?: unknown) =>
    new AppError(400, 'BAD_REQUEST', message, details),
  validation: (message = 'Ошибка валидации', details?: unknown) =>
    new AppError(400, 'VALIDATION_ERROR', message, details),
  unauthorized: (message = 'Требуется авторизация') => new AppError(401, 'UNAUTHORIZED', message),
  forbidden: (message = 'Недостаточно прав') => new AppError(403, 'FORBIDDEN', message),
  /** Also used for cross-tenant ids: never reveal that a foreign resource exists. */
  notFound: (message = 'Не найдено') => new AppError(404, 'NOT_FOUND', message),
  conflict: (code: ErrorCode = 'CONFLICT', message = 'Конфликт', details?: unknown) =>
    new AppError(409, code, message, details),
  slotTaken: (details?: unknown) => new AppError(409, 'SLOT_TAKEN', 'Это время уже занято', details),
  versionConflict: (currentVersion: number) =>
    new AppError(409, 'VERSION_CONFLICT', 'Бронирование было изменено, обновите данные', {
      current_version: currentVersion,
    }),
  unprocessable: (code: ErrorCode = 'UNPROCESSABLE', message = 'Операция невозможна', details?: unknown) =>
    new AppError(422, code, message, details),
  /** retryAfterSec → details.retry_after_sec and a Retry-After header. */
  rateLimited: (message = 'Слишком много попыток, попробуйте позже', retryAfterSec?: number) =>
    new AppError(
      429,
      'RATE_LIMITED',
      message,
      retryAfterSec !== undefined ? { retry_after_sec: retryAfterSec } : undefined,
    ),
};
