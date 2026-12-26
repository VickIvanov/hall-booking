/**
 * Copy-paste shell examples for the integrations page. The inbound example signs the body exactly like the
 * backend verifies it: X-Webhook-Signature = "sha256=" + hex(HMAC_SHA256(secret, `${ts}.${body}`)).
 */

/** Single-quote a value for POSIX shells. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface InboundCurlOptions {
  inboundUrl: string;
  /** Real secret when revealed, otherwise a placeholder. */
  secret: string;
  bookingId?: string;
  kind: 'status_changed' | 'cancelled';
}

export function inboundExampleBody(kind: InboundCurlOptions['kind'], bookingId: string, eventId: string) {
  const base = { event_id: eventId, booking_id: bookingId, occurred_at: '__NOW__' };
  return kind === 'cancelled'
    ? { ...base, type: 'booking.cancelled', reason: 'Отменено в CRM' }
    : { ...base, type: 'booking.status_changed', status: 'confirmed', payment_status: 'paid' };
}

export function buildInboundCurl(opts: InboundCurlOptions): string {
  const bookingId = opts.bookingId ?? '<BOOKING_ID>';
  const body = JSON.stringify(inboundExampleBody(opts.kind, bookingId, '$EVENT_ID')).replace(
    '"__NOW__"',
    '"$NOW"',
  );
  // Body goes in double quotes so $EVENT_ID / $NOW expand; JSON contains no other $ or backticks.
  const escaped = body.replace(/(["\\])/g, '\\$1');
  return [
    `SECRET=${shellQuote(opts.secret)}`,
    `EVENT_ID="crm-$(date +%s)"`,
    `NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"`,
    `BODY="${escaped}"`,
    `TS=$(date +%s)`,
    `SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')`,
    `curl -i -X POST ${shellQuote(opts.inboundUrl)} \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -H "X-Webhook-Id: $EVENT_ID" \\`,
    `  -H 'X-Webhook-Event: ${opts.kind === 'cancelled' ? 'booking.cancelled' : 'booking.status_changed'}' \\`,
    `  -H "X-Webhook-Timestamp: $TS" \\`,
    `  -H "X-Webhook-Signature: sha256=$SIG" \\`,
    `  -d "$BODY"`,
  ].join('\n');
}

/** Example calls to the external REST API with an API key. */
export function buildExternalApiCurl(origin: string, apiKey: string): string {
  const key = shellQuote(apiKey);
  return [
    `# Список бронирований`,
    `curl -s ${shellQuote(`${origin}/api/v1/external/bookings`)} -H "X-Api-Key: "${key}`,
    ``,
    `# Смена статуса оплаты (идемпотентно: повтор с тем же ключом не изменит данные дважды)`,
    `curl -s -X PATCH ${shellQuote(`${origin}/api/v1/external/bookings/<BOOKING_ID>`)} \\`,
    `  -H "X-Api-Key: "${key} \\`,
    `  -H "Idempotency-Key: $(uuidgen)" \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d '{"payment_status":"paid"}'`,
  ].join('\n');
}
