/**
 * Per-test-file databases on a throwaway docker Postgres of their own (compose service `postgres-test`, 5434, tmpfs —
 * never the demo cluster on 5433, whose change feed test transactions would hold back):
 *  - a migrated template `hb_tpl_<hash of migrations>` is created once (advisory-locked, shared by concurrent runs);
 *  - each test file clones it into `hb_test_<pid>_<rand>` and drops it (WITH FORCE) at the end;
 *  - databases left by dead processes and templates of older migration sets are dropped opportunistically.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { createDb, type Db } from '../src/db/index';
import { MIGRATIONS_DIR, runMigrations } from '../src/db/migrate';

export const DEFAULT_ADMIN_URL = 'postgres://hb:hb@localhost:5434/postgres';
export const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? DEFAULT_ADMIN_URL;

function urlFor(dbName: string): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${dbName}`;
  return u.toString();
}

function migrationsHash(): string {
  const h = createHash('sha256');
  for (const f of readdirSync(MIGRATIONS_DIR)
    .filter((x) => x.endsWith('.sql'))
    .sort()) {
    h.update(f).update(readFileSync(path.join(MIGRATIONS_DIR, f)));
  }
  return h.digest('hex').slice(0, 12);
}

async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: ADMIN_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Creates (once) the migrated template database and returns its name. */
export async function ensureTemplate(): Promise<string> {
  const name = `hb_tpl_${migrationsHash()}`;
  await withAdmin(async (c) => {
    await c.query('SELECT pg_advisory_lock(727002)');
    try {
      // Templates of other migration sets are dead weight (one per migrations change); one still being cloned by a
      // concurrent run of another checkout stays (DROP fails while in use) and goes next time.
      const stale = await c.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE datname ~ '^hb_tpl_[0-9a-f]{12}$' AND datname <> $1",
        [name],
      );
      for (const { datname } of stale.rows) {
        await c.query(`DROP DATABASE IF EXISTS "${datname}"`).catch(() => {});
      }
      const exists = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
      if (exists.rowCount) return;
      const building = `${name}_build_${process.pid}`;
      await c.query(`DROP DATABASE IF EXISTS "${building}" WITH (FORCE)`);
      await c.query(`CREATE DATABASE "${building}"`);
      await runMigrations(urlFor(building));
      await c.query(`ALTER DATABASE "${building}" RENAME TO "${name}"`);
    } finally {
      await c.query('SELECT pg_advisory_unlock(727002)');
    }
  });
  return name;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Drops hb_test_<pid>_* databases whose process is gone. */
export async function dropOrphanDatabases(): Promise<void> {
  await withAdmin(async (c) => {
    const { rows } = await c.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname LIKE 'hb_test_%'",
    );
    for (const { datname } of rows) {
      const pid = Number(/^hb_test_(\d+)_/.exec(datname)?.[1]);
      if (pid && !isAlive(pid))
        await c.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`).catch(() => {});
    }
  });
}

export interface TestDatabase {
  name: string;
  url: string;
  db: Db;
  drop(): Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const template = await ensureTemplate();
  const name = `hb_test_${process.pid}_${randomBytes(4).toString('hex')}`;
  await withAdmin(async (c) => {
    // Concurrent clones of one template can transiently fail with 55006 (template in use) — retry.
    for (let attempt = 0; ; attempt++) {
      try {
        await c.query(`CREATE DATABASE "${name}" TEMPLATE "${template}"`);
        return;
      } catch (err) {
        if ((err as { code?: string }).code !== '55006' || attempt >= 30) throw err;
        await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
      }
    }
  });
  const url = urlFor(name);
  const db = createDb(url, { max: 5 });
  return {
    name,
    url,
    db,
    async drop() {
      await db.destroy();
      await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
    },
  };
}
