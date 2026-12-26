import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { verifySignature } from '@hb/shared/webhook-signature';
import { buildExternalApiCurl, buildInboundCurl, shellQuote } from './curl';

/** Runs the generated script with `curl` replaced by a function that prints headers and body. */
function runInbound(script: string) {
  const fake = `curl() { while [ $# -gt 0 ]; do case "$1" in -H) echo "H:$2"; shift 2;; -d) echo "BODY:$2"; shift 2;; *) shift;; esac; done; }\n`;
  return execFileSync('bash', ['-c', fake + script], { encoding: 'utf8' });
}

describe('inbound curl example', () => {
  const secret = "whsec_te'st$secret";

  it.each(['cancelled', 'status_changed'] as const)(
    'produces a body signed the way the server verifies (%s)',
    (kind) => {
      const out = runInbound(
        buildInboundCurl({
          inboundUrl: 'http://x/api/v1/integrations/inbound/1',
          secret,
          kind,
          bookingId: 'b-1',
        }),
      );
      const headers = Object.fromEntries(
        out
          .split('\n')
          .filter((l) => l.startsWith('H:'))
          .map((l) => {
            const [k, ...v] = l.slice(2).split(':');
            return [k!.trim().toLowerCase(), v.join(':').trim()];
          }),
      );
      const body = out
        .split('\n')
        .find((l) => l.startsWith('BODY:'))!
        .slice(5);
      const parsed = JSON.parse(body);
      expect(parsed.booking_id).toBe('b-1');
      expect(parsed.event_id).toMatch(/^crm-\d+$/);
      expect(headers['x-webhook-id']).toBe(parsed.event_id);
      expect(parsed.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(parsed.type).toBe(kind === 'cancelled' ? 'booking.cancelled' : 'booking.status_changed');
      const result = verifySignature({
        secret,
        timestamp: headers['x-webhook-timestamp'],
        signature: headers['x-webhook-signature'],
        rawBody: body,
      });
      expect(result).toEqual({ ok: true });
    },
  );

  it('quotes shell values safely', () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
    expect(buildExternalApiCurl('http://h', 'hbk_1')).toContain('X-Api-Key');
  });
});
