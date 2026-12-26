import type {
  ApiKeyDto,
  DeliveryStatus,
  InboundEventDto,
  IntegrationEndpointDto,
  WebhookDeliveryDto,
  WebhookEventType,
} from '@hb/shared';
import { apiPaths } from '@hb/shared';
import type { Config } from '../../config';
import { toIso } from '../../lib/mappers';
import { PAUSED_UNTIL } from './delivery';

export interface EndpointRow {
  id: string;
  name: string;
  url: string;
  secret: string;
  event_types: WebhookEventType[];
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export function maskSecret(secret: string): string {
  return `${secret.slice(0, 10)}…`;
}

export function inboundUrl(config: Config, endpointId: string): string {
  return `${config.PUBLIC_API_URL.replace(/\/+$/, '')}${apiPaths.inbound(endpointId)}`;
}

export function toEndpointDto(row: EndpointRow, config: Config): IntegrationEndpointDto {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    event_types: row.event_types,
    is_active: row.is_active,
    secret_preview: maskSecret(row.secret),
    inbound_url: inboundUrl(config, row.id),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

export interface DeliveryRow {
  id: string;
  endpoint_id: string;
  endpoint_name: string;
  event_id: string;
  event_type: WebhookEventType;
  aggregate_id: string;
  status: DeliveryStatus;
  attempts: number;
  total_attempts: number;
  manual_retries: number;
  next_attempt_at: Date;
  last_attempt_at: Date | null;
  last_status_code: number | null;
  last_error: string | null;
  delivered_at: Date | null;
  created_at: Date;
}

export function toDeliveryDto(row: DeliveryRow): WebhookDeliveryDto {
  const scheduled = row.status === 'pending' || row.status === 'failed';
  return {
    id: row.id,
    endpoint_id: row.endpoint_id,
    endpoint_name: row.endpoint_name,
    event_id: row.event_id,
    event_type: row.event_type,
    booking_id: row.aggregate_id,
    status: row.status,
    attempts: row.attempts,
    total_attempts: row.total_attempts,
    manual_retries: row.manual_retries,
    // Parked behind a paused endpoint → no scheduled time.
    next_attempt_at: scheduled && row.next_attempt_at < PAUSED_UNTIL ? toIso(row.next_attempt_at) : null,
    last_attempt_at: toIso(row.last_attempt_at),
    last_status_code: row.last_status_code,
    last_error: row.last_error,
    delivered_at: toIso(row.delivered_at),
    created_at: toIso(row.created_at),
  };
}

export interface InboundEventRow {
  id: string;
  endpoint_id: string;
  event_id: string;
  type: string;
  booking_id: string | null;
  result_status: number;
  result_body: unknown;
  payload: unknown;
  received_at: Date;
  duplicate_count: number;
  last_duplicate_at: Date | null;
}

export function toInboundEventDto(row: InboundEventRow): InboundEventDto {
  return {
    id: row.id,
    endpoint_id: row.endpoint_id,
    event_id: row.event_id,
    type: row.type,
    booking_id: row.booking_id,
    result_status: row.result_status,
    result_body: row.result_body,
    payload: row.payload,
    received_at: toIso(row.received_at),
    duplicate_count: row.duplicate_count,
    last_duplicate_at: toIso(row.last_duplicate_at),
  };
}

export interface ApiKeyRow {
  id: string;
  name: string;
  key_prefix: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

export function toApiKeyDto(row: ApiKeyRow): ApiKeyDto {
  return {
    id: row.id,
    name: row.name,
    key_prefix: row.key_prefix,
    created_at: toIso(row.created_at),
    last_used_at: toIso(row.last_used_at),
    revoked_at: toIso(row.revoked_at),
  };
}
