import { Slug } from '@hb/shared';
import type { DbOrTrx } from '../../db/index';

const RU_TO_LAT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l',
  м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh',
  щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', '№': '',
}; // prettier-ignore

const MAX_LEN = 63;
const FALLBACK = 'studio';

/**
 * Business name → candidate slug: Russian transliteration, lowercase latin/digits, single dashes, 3..63 chars.
 * Always returns a value that passes the Slug schema (falls back to "studio" when nothing usable remains).
 */
export function slugify(name: string): string {
  const latin = Array.from(name.toLowerCase())
    .map((ch) => RU_TO_LAT[ch] ?? ch)
    .join('')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip combining accents (é → e)
    .toLowerCase();
  let slug = latin
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_LEN)
    .replace(/-+$/g, '');
  if (slug.length === 0) slug = FALLBACK;
  else if (slug.length < 3) slug = `${slug}-${FALLBACK}`;
  return slug;
}

export function isValidSlug(value: string): boolean {
  return Slug.safeParse(value).success;
}

/** base, base-2, base-3 … — keeps the result within 63 chars. */
export function slugCandidate(base: string, n: number): string {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  return `${base.slice(0, MAX_LEN - suffix.length).replace(/-+$/g, '')}${suffix}`;
}

/**
 * First free slug among base, base-2, … (one query). The unique index stays the source of truth: callers insert
 * and retry on SLUG_TAKEN if a concurrent request grabbed the same value in between.
 */
export async function findFreeSlug(db: DbOrTrx, base: string): Promise<string> {
  const prefix = `${base.slice(0, MAX_LEN - 4)}%`; // slugs never contain LIKE wildcards
  // Old slugs of renamed businesses are reserved too (their public links still point there).
  const taken = new Set(
    (
      await db
        .selectFrom('businesses')
        .select('slug')
        .where('slug', 'like', prefix)
        .unionAll(db.selectFrom('business_slug_history').select('slug').where('slug', 'like', prefix))
        .execute()
    ).map((r) => r.slug),
  );
  for (let n = 1; ; n += 1) {
    const candidate = slugCandidate(base, n);
    if (!taken.has(candidate)) return candidate;
  }
}
