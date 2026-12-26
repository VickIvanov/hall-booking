/**
 * Drift guard for the hand-written Kysely types (src/db/types.ts): every table of the migrated schema and every
 * column must be declared there, and nothing declared may be missing from the schema. A migration that adds or
 * renames a column fails here instead of at runtime.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from './db';

function declaredTables(): Map<string, Set<string>> {
  const src = readFileSync(path.resolve(import.meta.dirname, '../src/db/types.ts'), 'utf8');
  const block = (name: string) => {
    const m = new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(src);
    if (!m) throw new Error(`interface ${name} not found in types.ts`);
    return m[1]!;
  };
  const props = (body: string) => new Set([...body.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]!));
  const out = new Map<string, Set<string>>();
  for (const m of block('DB').matchAll(/^ {2}(\w+): (\w+);/gm)) {
    const [, table, iface] = m as unknown as [string, string, string];
    out.set(table, props(block(iface)));
  }
  return out;
}

let tdb: TestDatabase;
beforeAll(async () => {
  tdb = await createTestDatabase();
});
afterAll(async () => {
  await tdb?.drop();
});

describe('src/db/types.ts mirrors the migrated schema', () => {
  it('has exactly the tables and columns of information_schema', async () => {
    const { rows } = await sql<{ table_name: string; column_name: string }>`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public' and table_name <> 'schema_migrations'
      order by table_name, ordinal_position`.execute(tdb.db);
    const actual = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!actual.has(r.table_name)) actual.set(r.table_name, new Set());
      actual.get(r.table_name)!.add(r.column_name);
    }
    const declared = declaredTables();
    expect([...declared.keys()].sort()).toEqual([...actual.keys()].sort());
    for (const [table, cols] of actual) {
      expect([...(declared.get(table) ?? [])].sort(), table).toEqual([...cols].sort());
    }
  });
});
