import { execFileSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';
import { ADMIN_URL, DEFAULT_ADMIN_URL, dropOrphanDatabases, ensureTemplate } from './db';

const ROOT = path.resolve(import.meta.dirname, '../..');

async function reachable(url: string): Promise<boolean> {
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => {});
  }
}

/**
 * The suite runs on its own Postgres (compose service postgres-test on 127.0.0.1:5434, tmpfs), not on the demo
 * cluster. When the default one is not running yet it is started here; a custom TEST_DATABASE_ADMIN_URL is used as is.
 */
async function ensureTestPostgres(): Promise<void> {
  if (await reachable(ADMIN_URL)) return;
  if (ADMIN_URL !== DEFAULT_ADMIN_URL) {
    throw new Error(`Test Postgres is not reachable at TEST_DATABASE_ADMIN_URL (${new URL(ADMIN_URL).host})`);
  }
  execFileSync('docker', ['compose', '--profile', 'test', 'up', '-d', '--wait', 'postgres-test'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (!(await reachable(ADMIN_URL))) throw new Error('postgres-test started but is not reachable on 5434');
}

/** Runs once per `vitest run`: build the migrated template up front so test files only clone it. */
export default async function setup(): Promise<void> {
  await ensureTestPostgres();
  await dropOrphanDatabases();
  await ensureTemplate();
}
