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
  /** Re-queued manually and not attempted since: the response on record is from before the retry. */
  afterManualRetry: boolean;
  /**
   * «Попыток» cell. Without manual retries — the count; after them the history stays readable:
   * «3 попытки, затем ручной повтор», «3 попытки, затем ручной повтор + 1».
   */
  attemptsLabel: string;
  /** «HTTP 401» once (null when there was no HTTP response), prefixed with «до повтора:» after a manual retry. */
  statusText: string | null;
  /** The error text when it says more than the status code (never «HTTP 401» twice). */
  error: string | null;
  /** What a typical failure means and where to fix it (401/403 → the signature/secret). */
  hint: string | null;
}

const attemptsWord = (n: number) => plural(n, ['попытка', 'попытки', 'попыток']);

function plural(n: number, forms: readonly [string, string, string]): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
  return forms[2];
}

const RESPONSE_HINTS: Record<number, string> = {
  401: 'Подпись отклонена — проверьте, что секрет во внешней системе совпадает с секретом этого подключения',
  403: 'Подпись отклонена — проверьте, что секрет во внешней системе совпадает с секретом этого подключения',
  404: 'Адрес не найден — проверьте URL подключения',
  410: 'Внешняя система отключила этот адрес — проверьте URL подключения',
  413: 'Внешняя система не принимает такой размер запроса',
  429: 'Внешняя система ограничивает частоту запросов — доставка будет повторена позже',
};

/** How the deliveries log shows the attempts and the last response of a delivery. */
export function deliveryResponseView(
  d: Pick<
    WebhookDeliveryDto,
    | 'status'
    | 'attempts'
    | 'total_attempts'
    | 'manual_retries'
    | 'last_attempt_at'
    | 'last_status_code'
    | 'last_error'
  >,
): DeliveryResponseView {
  const afterManualRetry = d.status === 'pending' && d.attempts === 0 && d.manual_retries > 0;
  const code = d.last_status_code;
  const codeText = code !== null ? `HTTP ${code}` : null;
  const rawError = d.last_error && d.last_error.trim() !== codeText ? d.last_error : null;
  const failed = code !== null && (code < 200 || code >= 300);
  const before = d.total_attempts - d.attempts; // attempts made before the latest manual retry
  const attemptsLabel =
    d.manual_retries === 0
      ? String(d.total_attempts)
      : `${before} ${attemptsWord(before)}, затем ручной повтор${d.manual_retries > 1 ? ` (×${d.manual_retries})` : ''}${
          d.attempts > 0 ? ` + ${d.attempts}` : ''
        }`;
  return {
    afterManualRetry,
    attemptsLabel,
    statusText: codeText && afterManualRetry ? `до повтора: ${codeText}` : codeText,
    error: rawError && afterManualRetry && !codeText ? `до повтора: ${rawError}` : rawError,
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

/** New endpoint form; on a deployment the URL is pre-filled with that deployment's mock CRM. */
export function emptyEndpointForm(env: MockCrmEnv = mockCrmEnv()): EndpointForm {
  return {
    name: 'amoCRM',
    url: env.local ? '' : (env.presets[0]?.url ?? ''),
    event_types: [...WEBHOOK_EVENT_TYPES],
    is_active: true,
  };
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

export interface MockCrmPreset {
  label: string;
  url: string;
}

/** Where the bundled mock CRM lives for the app opened at `location`. */
export interface MockCrmEnv {
  /** The app runs on this machine (docker compose / dev server): the mock CRM is a separate service on :4000. */
  local: boolean;
  /** Mock CRM page: http://localhost:4000 locally, <origin>/crm/ on a deployment (one origin routes /crm/ to it). */
  uiUrl: string;
  /** Link text for uiUrl, without the scheme. */
  uiLabel: string;
  /** Quick-fill webhook URLs; the first one is the default of a new endpoint on a deployment. */
  presets: MockCrmPreset[];
  /** Origin of a mock CRM served by this same deployment (its /crm/api is reachable from the page), else null. */
  sameOrigin: string | null;
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Webhook receiver path of the mock CRM (mock-crm/src/app.ts WEBHOOK_PATH). */
const MOCK_CRM_WEBHOOK_PATH = '/webhooks/hall-booking';
/** Path prefix under which a single-origin deployment serves the mock CRM (docker/render/nginx.conf). */
const DEPLOYED_MOCK_PREFIX = '/crm';
const LOCAL_MOCK_UI = 'http://localhost:4000';

type LocationLike = Pick<Location, 'origin' | 'hostname'>;

const currentLocation = (): LocationLike =>
  typeof window === 'undefined' ? { origin: 'http://localhost', hostname: 'localhost' } : window.location;

export function mockCrmEnv(location: LocationLike = currentLocation()): MockCrmEnv {
  if (LOCAL_HOSTNAMES.has(location.hostname)) {
    return {
      local: true,
      uiUrl: LOCAL_MOCK_UI,
      uiLabel: 'localhost:4000',
      presets: [
        { label: 'Мок CRM (docker)', url: `http://mock-crm:4000${MOCK_CRM_WEBHOOK_PATH}` },
        { label: 'Мок CRM (локально)', url: `${LOCAL_MOCK_UI}${MOCK_CRM_WEBHOOK_PATH}` },
      ],
      sameOrigin: null,
    };
  }
  const base = `${location.origin}${DEPLOYED_MOCK_PREFIX}`;
  return {
    local: false,
    uiUrl: `${base}/`,
    uiLabel: `${base.replace(/^https?:\/\//, '')}/`,
    presets: [{ label: 'Мок CRM этого демо', url: `${base}${MOCK_CRM_WEBHOOK_PATH}` }],
    sameOrigin: location.origin,
  };
}

const MOCK_CRM_HOSTS = new Set(['mock-crm:4000', 'localhost:4000', '127.0.0.1:4000']);

/**
 * True when a webhook URL points at the bundled mock CRM: the docker / local service, or `<origin>/crm/webhooks/…`
 * of the deployment the app is opened at.
 */
export function isMockCrmUrl(url: string, location: LocationLike = currentLocation()): boolean {
  try {
    const u = new URL(url.trim());
    if (MOCK_CRM_HOSTS.has(u.host)) return u.pathname.startsWith('/webhooks/');
    return u.origin === location.origin && u.pathname.startsWith(`${DEPLOYED_MOCK_PREFIX}/webhooks/`);
  } catch {
    return false;
  }
}
