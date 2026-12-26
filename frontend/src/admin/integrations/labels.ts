import type { DeliveryStatus, WebhookDeliveryDto, WebhookEventType } from '@hb/shared';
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

export interface DeliveryResponseView {
  /** True when the row was manually re-queued: the attempt counter restarted, the response is from before it. */
  afterManualRetry: boolean;
  /** «Попыток» cell: «0 после ручного повтора» instead of a bare 0 that looks like the history was erased. */
  attemptsLabel: string;
  /** «HTTP 401» once (null when there was no HTTP response), prefixed with «до повтора:» after a manual retry. */
  statusText: string | null;
  /** The error text when it says more than the status code (never «HTTP 401» twice). */
  error: string | null;
  /** What a typical failure means and where to fix it (401/403 → the signature/secret). */
  hint: string | null;
}

const RESPONSE_HINTS: Record<number, string> = {
  401: 'Подпись отклонена — проверьте, что секрет во внешней системе совпадает с секретом этого подключения',
  403: 'Подпись отклонена — проверьте, что секрет во внешней системе совпадает с секретом этого подключения',
  404: 'Адрес не найден — проверьте URL подключения',
  410: 'Внешняя система отключила этот адрес — проверьте URL подключения',
  413: 'Внешняя система не принимает такой размер запроса',
  429: 'Внешняя система ограничивает частоту запросов — доставка будет повторена позже',
};

/** How the deliveries log shows the last response of a delivery. */
export function deliveryResponseView(
  d: Pick<WebhookDeliveryDto, 'status' | 'attempts' | 'last_attempt_at' | 'last_status_code' | 'last_error'>,
): DeliveryResponseView {
  const afterManualRetry = d.status === 'pending' && d.attempts === 0 && d.last_attempt_at !== null;
  const code = d.last_status_code;
  const codeText = code !== null ? `HTTP ${code}` : null;
  const error = d.last_error && d.last_error.trim() !== codeText ? d.last_error : null;
  const failed = code !== null && (code < 200 || code >= 300);
  return {
    afterManualRetry,
    attemptsLabel: afterManualRetry ? '0 после ручного повтора' : String(d.attempts),
    statusText: codeText && afterManualRetry ? `до повтора: ${codeText}` : codeText,
    error,
    hint:
      failed && d.status !== 'delivered'
        ? (RESPONSE_HINTS[code] ??
          (code >= 500 ? 'Ошибка на стороне внешней системы — доставка повторяется автоматически' : null))
        : null,
  };
}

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
