import type { DeliveryStatus, WebhookEventType } from '@hb/shared';
import { HttpUrl, WEBHOOK_EVENT_TYPES } from '@hb/shared';

export const EVENT_LABEL: Record<WebhookEventType, string> = {
  'booking.created': 'Создание',
  'booking.updated': 'Изменение',
  'booking.cancelled': 'Отмена',
};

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
