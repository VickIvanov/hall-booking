/** Small Russian text helpers for the client pages. */

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Russian plural: plural(5, ['час', 'часа', 'часов']) → "часов". */
export function plural(n: number, forms: readonly [one: string, few: string, many: string]): string {
  const mod10 = Math.abs(n) % 10;
  const mod100 = Math.abs(n) % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
  return forms[2];
}

export const hoursLabel = (h: number) => `${h} ${plural(h, ['час', 'часа', 'часов'])}`;

/** «Вторая локация, ул. 1» — location name and address when both exist. */
export const locationLabel = (l: { name: string; address: string | null }) =>
  l.address ? `${l.name}, ${l.address}` : l.name;

/**
 * Location line under the business name: the primary (first-created — the API lists locations in creation order)
 * location, plus how many there are when more than one. A single location without an address → null (nothing to show).
 */
export function businessLocationLine(
  locations: readonly { name: string; address: string | null }[],
): string | null {
  const primary = locations[0];
  if (!primary) return null;
  if (locations.length === 1) return primary.address;
  const n = locations.length;
  return `${locationLabel(primary)} · всего ${n} ${plural(n, ['локация', 'локации', 'локаций'])}`;
}

/** True when the online-cancel deadline (start − policy hours) of a booking starting at `startsAt` has passed. */
export function cancelDeadlinePassed(startsAt: string, policyHours: number, now = Date.now()): boolean {
  return policyHours > 0 && Date.parse(startsAt) - policyHours * 3_600_000 <= now;
}
