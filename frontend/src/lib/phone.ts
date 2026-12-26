import { E164, normalizePhone } from '@hb/shared';

/** Phone validation with the same normalization the API applies ("8 999 …" → "+7999…"). */
export function phoneError(raw: string, emptyMessage = 'Укажите телефон клиента'): string | null {
  if (!raw.trim()) return emptyMessage;
  return E164.safeParse(normalizePhone(raw)).success ? null : 'Неверный номер телефона';
}
