/**
 * HMAC signing scheme shared by outbound webhooks (worker), inbound API verification (backend)
 * and the mock CRM. Node-only (uses node:crypto) — import via "@hb/shared/webhook-signature", never from the frontend.
 *
 * signature = "sha256=" + hex(HMAC_SHA256(secret, `${timestamp}.${rawBody}`)), timestamp = unix seconds.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_HEADERS = {
  id: 'x-webhook-id',
  event: 'x-webhook-event',
  timestamp: 'x-webhook-timestamp',
  signature: 'x-webhook-signature',
} as const;

/** Max allowed clock skew / replay window. */
export const SIGNATURE_TOLERANCE_SEC = 300;

export function computeSignature(secret: string, timestamp: number | string, rawBody: string): string {
  const hmac = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `sha256=${hmac}`;
}

export interface SignedHeaders {
  'X-Webhook-Id': string;
  'X-Webhook-Event': string;
  'X-Webhook-Timestamp': string;
  'X-Webhook-Signature': string;
  'Content-Type': 'application/json';
}

/** Builds the full header set for a signed request. */
export function signRequest(opts: {
  secret: string;
  id: string;
  event: string;
  rawBody: string;
  nowSec?: number;
}): SignedHeaders {
  const ts = String(opts.nowSec ?? Math.floor(Date.now() / 1000));
  return {
    'X-Webhook-Id': opts.id,
    'X-Webhook-Event': opts.event,
    'X-Webhook-Timestamp': ts,
    'X-Webhook-Signature': computeSignature(opts.secret, ts, opts.rawBody),
    'Content-Type': 'application/json',
  };
}

export type VerifyResult = { ok: true } | { ok: false; reason: 'missing' | 'stale' | 'mismatch' };

/** Constant-time verification incl. timestamp freshness. */
export function verifySignature(opts: {
  secret: string;
  rawBody: string;
  timestamp: string | undefined;
  signature: string | undefined;
  nowSec?: number;
  toleranceSec?: number;
}): VerifyResult {
  const { timestamp, signature } = opts;
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return { ok: false, reason: 'missing' };
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > (opts.toleranceSec ?? SIGNATURE_TOLERANCE_SEC)) {
    return { ok: false, reason: 'stale' };
  }
  const expected = Buffer.from(computeSignature(opts.secret, timestamp, opts.rawBody));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true };
}
