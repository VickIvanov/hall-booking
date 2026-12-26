import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { ZodError } from 'zod';
import { AppError } from './errors';
import { mapPgError } from './pg-errors';

/** Uniform error format: `{ error: { code, message, details? } }`. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | AppError | Error, request, reply) => {
    if (err instanceof AppError) {
      if (err.statusCode >= 500) request.log.error({ err }, err.message);
      return reply.status(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined && { details: err.details }),
        },
      });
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

    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Ошибка валидации', details: err.issues },
      });
    }

    if (isResponseSerializationError(err)) {
      request.log.error({ err, issues: err.cause.issues }, 'response serialization failed');
      return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Внутренняя ошибка сервера' } });
    }

    const mapped = mapPgError(err);
    if (mapped) {
      return reply.status(mapped.statusCode).send({
        error: {
          code: mapped.code,
          message: mapped.message,
          ...(mapped.details !== undefined && { details: mapped.details }),
        },
      });
    }

    const statusCode = (err as FastifyError).statusCode;
    if (statusCode === 429) {
      return reply
        .status(429)
        .send({ error: { code: 'RATE_LIMITED', message: 'Слишком много запросов, попробуйте позже' } });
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
