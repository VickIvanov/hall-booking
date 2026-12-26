import type { FastifyInstance } from 'fastify';

/**
 * Replaces the JSON parser IN THE CURRENT ENCAPSULATION CONTEXT so `request.rawBody` holds the exact bytes
 * (needed for HMAC verification). Register inside the plugin that owns the signed route only.
 */
export function registerRawJsonParser(app: FastifyInstance): void {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    request.rawBody = raw;
    if (raw.length === 0) return done(null, {});
    try {
      done(null, JSON.parse(raw));
    } catch {
      const err = new Error('Некорректный JSON') as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });
}
