import { loadConfig } from '../src/config';
import { runMigrations } from '../src/db/migrate';

const config = loadConfig();
const applied = await runMigrations(config.DATABASE_URL, { log: (m) => console.log(`[migrate] ${m}`) });
console.log(`[migrate] done, ${applied.length} new migration(s)`);
