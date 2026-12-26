import type { DeliveryStatus, WebhookEventType } from '@hb/shared';
import { HttpUrl, WEBHOOK_EVENT_TYPES } from '@hb/shared';

export const EVENT_LABEL: Record<WebhookEventType, string> = {
  'booking.created': 'Создание',
  'booking.updated': 'Изменение',
  'booking.cancelled': 'Отмена',
};

const INBOUND_TYPE_LABEL: Record<string, string> = {
  'booking.status_changed': 'Смена статуса',
  'booking.cancelled': 'Отмена',
};

/** Russian label for an inbound event type; unknown types are shown as is. */
export const inboundTypeLabel = (type: string) => INBOUND_TYPE_LABEL[type] ?? type;

/** Human-readable reason stored with an inbound result (`{error:{message}}`), or null for successful events. */
export function inboundResultReason(status: number, body: unknown): string | null {
  if (status < 300) return null;
  const err = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  const msg = err && typeof err === 'object' ? (err as { message?: unknown }).message : undefined;
  return typeof msg === 'string' && msg.trim() ? msg : null;
}

export const DELIVERY_STATUS: Record<DeliveryStatus, { label: string; color: string }> = {
  pending: { label: 'В очереди', color: 'blue' },
  failed: { label: 'Ошибка, повтор', color: 'orange' },
  delivered: { label: 'Доставлено', color: 'teal' },
  dead: { label: 'Не доставлено', color: 'red' },
};

export interface EndpointForm {
  name: string;
  url: string;
  event_types: WebhookEventType[];
  is_active: boolean;
}

export function emptyEndpointForm(): EndpointForm {
  return { name: 'amoCRM', url: '', event_types: [...WEBHOOK_EVENT_TYPES], is_active: true };
}

export function validateEndpoint(v: EndpointForm): Partial<Record<keyof EndpointForm, string>> {
  const e: Partial<Record<keyof EndpointForm, string>> = {};
  if (!v.name.trim()) e.name = 'Укажите название';
  if (!HttpUrl.safeParse(v.url.trim()).success) e.url = 'Нужен адрес вида https://example.com/webhook';
  if (v.event_types.length === 0) e.event_types = 'Выберите хотя бы одно событие';
  return e;
}

/** Short id for tables: first 8 chars of a uuid. */
export const shortId = (id: string) => id.slice(0, 8);

/** Public UI of the bundled mock CRM (docker compose maps it to localhost:4000). */
export const MOCK_CRM_UI_URL = 'http://localhost:4000';

/** Quick-fill webhook URLs of the bundled mock CRM. */
export const MOCK_CRM_URLS = [
  { label: 'Мок CRM (docker)', url: 'http://mock-crm:4000/webhooks/hall-booking' },
  { label: 'Мок CRM (локально)', url: 'http://localhost:4000/webhooks/hall-booking' },
] as const;

const MOCK_CRM_HOSTS = new Set(['mock-crm:4000', 'localhost:4000', '127.0.0.1:4000']);

/** True when a webhook URL points at the bundled mock CRM (it verifies signatures with a single configured secret). */
export function isMockCrmUrl(url: string): boolean {
  try {
    const u = new URL(url.trim());
    return MOCK_CRM_HOSTS.has(u.host) && u.pathname.startsWith('/webhooks/');
  } catch {
    return false;
  }
}
