/** Money helpers for admin forms: the API speaks integer kopecks, the UI edits rubles. */

/** Rubles (may have up to 2 decimals) → integer kopecks. */
export function rubToKopecks(rub: number): number {
  return Math.round(rub * 100);
}

/** Integer kopecks → rubles for number inputs. */
export function kopecksToRub(kopecks: number): number {
  return kopecks / 100;
}

/** Mantine NumberInput returns number | string ('' when empty). */
export function parseRubInput(value: number | string): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const normalized = value.replace(/\s/g, '').replace(',', '.');
  if (normalized === '') return null;
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}
