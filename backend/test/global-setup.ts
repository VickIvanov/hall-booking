import { dropOrphanDatabases, ensureTemplate } from './db';

/** Runs once per `vitest run`: build the migrated template up front so test files only clone it. */
export default async function setup(): Promise<void> {
  await dropOrphanDatabases();
  await ensureTemplate();
}
