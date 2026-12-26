/** In-memory state of the mock CRM (lost on restart — it is a demo double, not a store). */
import type { WebhookPayload } from '@hb/shared';

export interface MockConfig {
  /** Endpoint secret (whsec_...) used to verify our webhooks and to sign inbound events. */
  secret: string | null;
  /** Integration endpoint id in hall-booking — inbound events go to /api/v1/integrations/inbound/:endpoint_id. */
  endpoint_id: string | null;
  /** Failure injection: the next N webhook requests are answered with fail_status (before verification). */
  fail_next: number;
  fail_status: number;
  /** Artificial latency for every webhook request (to trigger the sender's timeout). */
  delay_ms: number;
}

export interface ReceivedEvent {
  id: string;
  /** Link (hall-booking endpoint) whose secret verified this webhook; null = the unnamed active secret. */
  endpoint_id: string | null;
  type: string;
  occurred_at: string;
  received_at: string;
  source: string;
  booking_id: string;
  payload: WebhookPayload;
  /** How many times this event id arrived (>1 = sender retried / duplicated; processed once). */
  deliveries: number;
}

export interface BookingView {
  id: string;
  version: number;
  status: string;
  payment_status: string;
  starts_at: string;
  ends_at: string;
  client_name: string;
  external_ref: string | null;
  /** Link that delivered the latest snapshot — inbound events for this booking go back through it. */
  endpoint_id: string | null;
  last_event_type: string;
  updated_at: string;
}

export interface InboundLogEntry {
  at: string;
  endpoint_id: string;
  event_id: string;
  type: string;
  booking_id: string | null;
  request_no: number;
  status: number;
  response: unknown;
  /** hall-booking answered with the stored result of this event id (Idempotent-Replayed: true) — a duplicate. */
  replayed: boolean;
}

export interface MockStats {
  requests: number;
  accepted: number;
  duplicates: number;
  rejected_signature: number;
  rejected_payload: number;
  injected_failures: number;
}

/** One hall-booking integration endpoint the mock is connected to. */
export interface MockLink {
  endpoint_id: string;
  secret: string;
}

export class MockState {
  config: MockConfig;
  /**
   * Every endpoint this mock knows (endpoint_id → secret). Several businesses can point their endpoints at one mock
   * CRM: a webhook is accepted when any known secret verifies it. `config` holds the active link (the default for
   * inbound events and the one shown in the settings form).
   */
  readonly links = new Map<string, string>();
  readonly events = new Map<string, ReceivedEvent>();
  readonly bookings = new Map<string, BookingView>();
  inbound: InboundLogEntry[] = [];
  stats: MockStats = MockState.emptyStats();

  constructor(initial: Partial<MockConfig> = {}) {
    this.config = {
      secret: null,
      endpoint_id: null,
      fail_next: 0,
      fail_status: 500,
      delay_ms: 0,
      ...initial,
    };
    if (this.config.secret && this.config.endpoint_id) {
      this.links.set(this.config.endpoint_id, this.config.secret);
    }
  }

  /** Adds or replaces a link; `activate` also makes it the active one. */
  upsertLink(link: MockLink, activate: boolean): void {
    this.links.set(link.endpoint_id, link.secret);
    if (activate) {
      this.config.endpoint_id = link.endpoint_id;
      this.config.secret = link.secret;
    }
  }

  /** Secrets to verify a webhook with: every link, plus an active secret that has no endpoint id yet. */
  candidateSecrets(): { endpoint_id: string | null; secret: string }[] {
    const out: { endpoint_id: string | null; secret: string }[] = [...this.links].map(
      ([endpoint_id, secret]) => ({
        endpoint_id,
        secret,
      }),
    );
    const { secret, endpoint_id } = this.config;
    if (secret && !out.some((c) => c.secret === secret)) out.unshift({ endpoint_id, secret });
    return out;
  }

  /** Link to send an inbound event with: the given endpoint, else the active one. */
  linkFor(endpointId: string | null | undefined): MockLink | null {
    if (endpointId) {
      const secret = this.links.get(endpointId);
      return secret ? { endpoint_id: endpointId, secret } : null;
    }
    const { secret, endpoint_id } = this.config;
    return secret && endpoint_id ? { secret, endpoint_id } : null;
  }

  static emptyStats(): MockStats {
    return {
      requests: 0,
      accepted: 0,
      duplicates: 0,
      rejected_signature: 0,
      rejected_payload: 0,
      injected_failures: 0,
    };
  }

  /** Records a verified webhook. Returns false for a duplicate (same event id) — no second effect. */
  receive(payload: WebhookPayload, nowIso: string, endpointId: string | null = null): boolean {
    const existing = this.events.get(payload.id);
    if (existing) {
      existing.deliveries += 1;
      this.stats.duplicates += 1;
      return false;
    }
    const booking = payload.data.booking;
    this.events.set(payload.id, {
      id: payload.id,
      type: payload.type,
      occurred_at: payload.occurred_at,
      received_at: nowIso,
      source: payload.source,
      endpoint_id: endpointId,
      booking_id: booking.id,
      payload,
      deliveries: 1,
    });
    this.stats.accepted += 1;
    // Consumer-side ordering guard: never let an older snapshot overwrite a newer one.
    const current = this.bookings.get(booking.id);
    if (!current || booking.version >= current.version) {
      this.bookings.set(booking.id, {
        id: booking.id,
        version: booking.version,
        status: booking.status,
        payment_status: booking.payment_status,
        starts_at: booking.starts_at,
        ends_at: booking.ends_at,
        client_name: booking.client_name,
        external_ref: booking.external_ref,
        endpoint_id: endpointId,
        last_event_type: payload.type,
        updated_at: booking.updated_at,
      });
    }
    return true;
  }

  /** Newest first. */
  listEvents(): ReceivedEvent[] {
    return [...this.events.values()].sort((a, b) => b.received_at.localeCompare(a.received_at));
  }

  listBookings(): BookingView[] {
    return [...this.bookings.values()].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  }

  logInbound(entry: InboundLogEntry): void {
    this.inbound.unshift(entry);
    if (this.inbound.length > 200) this.inbound.length = 200;
  }

  /** Clears received data and failure injection; keeps the links (secret / endpoint id). */
  reset(): void {
    this.events.clear();
    this.bookings.clear();
    this.inbound = [];
    this.stats = MockState.emptyStats();
    this.config.fail_next = 0;
    this.config.delay_ms = 0;
    this.config.fail_status = 500;
  }

  publicConfig() {
    const { secret, ...rest } = this.config;
    return {
      ...rest,
      secret_configured: secret != null,
      secret_preview: secret ? preview(secret) : null,
      links: [...this.links].map(([endpoint_id, s]) => ({
        endpoint_id,
        secret_preview: preview(s),
        active: endpoint_id === this.config.endpoint_id,
      })),
    };
  }
}

const preview = (secret: string) => `${secret.slice(0, 10)}…`;
