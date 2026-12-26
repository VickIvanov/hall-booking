import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { ZodError } from 'zod';
import { AppError } from './errors';
import { mapPgError } from './pg-errors';

/**
 * A ZodError raised by a handler (e.g. a raw-body route parsing its own body) as the same 400 VALIDATION_ERROR the
 * schema validation produces: details = [{ path: '/a/b', message }].
 */
export function zodValidationError(err: ZodError): AppError {
  return new AppError(
    400,
    'VALIDATION_ERROR',
    'Ошибка валидации',
    err.issues.map((i) => ({
      path: i.path.length ? `/${i.path.map(String).join('/')}` : '',
      message: i.message,
    })),
  );
}

/** Uniform error format: `{ error: { code, message, details? } }`. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | AppError | Error, request, reply) => {
    if (err instanceof AppError) {
      if (err.statusCode >= 500) request.log.error({ err }, err.message);
      const retryAfter = (err.details as { retry_after_sec?: unknown } | undefined)?.retry_after_sec;
      if (typeof retryAfter === 'number') reply.header('retry-after', String(retryAfter));
      return reply.status(err.statusCode).send(err.toBody());
    }

    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Ошибка валидации',
          details: err.validation.map((v) => ({
            path: v.instancePath,
            context: err.validationContext,
            message: v.message,
          })),
        },
      });
    }

    if (err instanceof ZodError) return reply.status(400).send(zodValidationError(err).toBody());

    if (isResponseSerializationError(err)) {
      request.log.error({ err, issues: err.cause.issues }, 'response serialization failed');
      return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Внутренняя ошибка сервера' } });
    }

    const mapped = mapPgError(err);
    if (mapped) return reply.status(mapped.statusCode).send(mapped.toBody());

    const statusCode = (err as FastifyError).statusCode;
    if (statusCode === 429) {
      // @fastify/rate-limit already set Retry-After (seconds); mirror it into the body.
      const retryAfter = Number(reply.getHeader('retry-after'));
      return reply.status(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: 'Слишком много запросов, попробуйте позже',
          ...(Number.isFinite(retryAfter) && retryAfter > 0 && { details: { retry_after_sec: retryAfter } }),
        },
      });
    }
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({
        error: { code: statusCode === 401 ? 'UNAUTHORIZED' : 'BAD_REQUEST', message: err.message },
      });
    }

    request.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Внутренняя ошибка сервера' } });
  });

  app.setNotFoundHandler((request, reply) => {
    reply
      .status(404)
      .send({ error: { code: 'NOT_FOUND', message: `Маршрут ${request.method} ${request.url} не найден` } });
  });
}
