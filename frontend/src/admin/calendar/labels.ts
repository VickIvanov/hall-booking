import type { BookingDto, PaymentStatus } from '@hb/shared';

export const STATUS_LABEL: Record<BookingDto['status'], string> = {
  pending: 'Ожидает подтверждения',
  confirmed: 'Подтверждено',
  cancelled: 'Отменено',
};
export const STATUS_COLOR: Record<BookingDto['status'], string> = {
  pending: 'yellow',
  confirmed: 'indigo',
  cancelled: 'gray',
};
export const PAYMENT_LABEL: Record<PaymentStatus, string> = {
  unpaid: 'Не оплачено',
  paid: 'Оплачено',
  refunded: 'Возврат',
};
export const SOURCE_LABEL: Record<BookingDto['source'], string> = {
  admin: 'Администратор',
  client: 'Клиент (онлайн)',
  external: 'Внешняя система',
};
export const CANCELLED_BY_LABEL: Record<NonNullable<BookingDto['cancelled_by']>, string> = {
  admin: 'администратором',
  client: 'клиентом',
  external: 'внешней системой',
  system: 'системой',
};
