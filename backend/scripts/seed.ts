/**
 * Idempotent demo seed (`npm run seed`; also run by docker compose on every backend start).
 * Must be safe to run repeatedly: detect the demo business by slug and skip if present.
 * TODO(seed owner): demo business «Студия Ипанема (демо)», 1 location, 5 halls, working hours, price rules,
 * duration discount, promo code, integration endpoint → MOCK_CRM_WEBHOOK_URL, a few bookings (via the same
 * service functions as the API so outbox events are emitted).
 */
import { loadConfig } from '../src/config';
import { createDb } from '../src/db/index';

const config = loadConfig();
const db = createDb(config.DATABASE_URL, { max: 2 });
try {
  const existing = await db
    .selectFrom('businesses')
    .select('id')
    .where('slug', '=', 'ipanema-demo')
    .executeTakeFirst();
  console.log(
    existing ? '[seed] demo business already present' : '[seed] nothing to seed yet (not implemented)',
  );
} finally {
  await db.destroy();
}
