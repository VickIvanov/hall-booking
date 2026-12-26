import { E164, normalizePhone } from '@hb/shared';

/** Phone validation with the same normalization the API applies ("8 999 …" → "+7999…"). */
export function phoneError(raw: string, emptyMessage = 'Укажите телефон клиента'): string | null {
  if (!raw.trim()) return emptyMessage;
  return E164.safeParse(normalizePhone(raw)).success ? null : 'Неверный номер телефона';
}

/** "+79993685397" → "+7 999 368-53-97" (Russian numbers); other numbers are returned as given. */
export function formatPhone(e164: string): string {
  const m = /^\+7(\d{3})(\d{3})(\d{2})(\d{2})$/.exec(e164);
  return m ? `+7 ${m[1]} ${m[2]}-${m[3]}-${m[4]}` : e164;
}

/** Any accepted input ("8 999…", "9993685397", "+7 (999)…") → the same display form the account will show. */
export const displayPhone = (raw: string) => formatPhone(normalizePhone(raw));
