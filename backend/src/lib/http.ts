import type { FastifyReply, FastifyRequest } from 'fastify';
import { errors } from './errors';

/** Optimistic lock token: body.version wins, else `If-Match: "3"` / `W/"3"` / `3`. */
export function expectedVersion(req: FastifyRequest, bodyVersion: number | undefined): number | undefined {
  if (bodyVersion !== undefined) return bodyVersion;
  const header = req.headers['if-match'];
  if (typeof header !== 'string' || header.trim() === '') return undefined;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(header.trim());
  if (!m) throw errors.badRequest('Некорректный заголовок If-Match: ожидается версия бронирования');
  return Number(m[1]);
}

/** Sets the ETag of a versioned resource (the booking version). */
export function withEtag(reply: FastifyReply, version: number): FastifyReply {
  return reply.header('etag', `"${version}"`);
}
