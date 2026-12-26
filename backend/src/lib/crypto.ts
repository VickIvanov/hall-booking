import { createHash, randomBytes } from 'node:crypto';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** URL-safe random token, e.g. for sessions / api keys / webhook secrets. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Prefixed secrets. Session tokens have no prefix. */
export const newApiKey = () => `hbk_${randomToken(24)}`;
export const newWebhookSecret = () => `whsec_${randomToken(24)}`;
