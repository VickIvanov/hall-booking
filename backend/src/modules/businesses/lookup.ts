import type { DbOrTrx } from '../../db/index';
import type { Business } from '../../db/types';
import { errors } from '../../lib/errors';

/** Public lookup by the slug of the business's booking link; unknown → 404. */
export async function loadBusinessBySlug(db: DbOrTrx, slug: string): Promise<Business> {
  const business = await db.selectFrom('businesses').selectAll().where('slug', '=', slug).executeTakeFirst();
  if (!business) throw errors.notFound('Бизнес не найден');
  return business;
}
