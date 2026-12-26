import type { DbOrTrx } from '../../db/index';
import type { Business } from '../../db/types';
import { errors } from '../../lib/errors';

/**
 * Public lookup by the slug of the business's booking link; unknown → 404. A slug the business used before (renamed
 * since) still resolves to it, so links already shared keep working; the result carries the current slug.
 */
export async function loadBusinessBySlug(db: DbOrTrx, slug: string): Promise<Business> {
  const business =
    (await db.selectFrom('businesses').selectAll().where('slug', '=', slug).executeTakeFirst()) ??
    (await db
      .selectFrom('business_slug_history as h')
      .innerJoin('businesses as b', 'b.id', 'h.business_id')
      .selectAll('b')
      .where('h.slug', '=', slug)
      .executeTakeFirst());
  if (!business) throw errors.notFound('Бизнес не найден');
  return business;
}

/** Slug is in use or reserved (an old slug of some business); `exceptBusinessId` may take its own old slug back. */
export async function isSlugTaken(db: DbOrTrx, slug: string, exceptBusinessId?: string): Promise<boolean> {
  let live = db.selectFrom('businesses').select('id').where('slug', '=', slug);
  let reserved = db.selectFrom('business_slug_history').select('business_id as id').where('slug', '=', slug);
  if (exceptBusinessId) {
    live = live.where('id', '<>', exceptBusinessId);
    reserved = reserved.where('business_id', '<>', exceptBusinessId);
  }
  return (await live.unionAll(reserved).limit(1).executeTakeFirst()) !== undefined;
}
