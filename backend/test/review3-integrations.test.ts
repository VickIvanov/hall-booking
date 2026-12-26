/**
 * Integration / infrastructure regressions of review round 3: the resume-vs-dispatch lost wakeup, a manual retry
 * fencing off a stale lease, DB pool resilience and session timeouts, change-feed lag in /api/health, batched and
 * single-replica housekeeping, stale test templates, and the docker / nginx hardening.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import type {
  KyselyPlugin,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from 'kysely';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiPaths } from '@hb/shared';
import { createDb, type Db } from '../src/db/index';
import {
  attemptDelivery,
  claimDueDeliveries,
  dispatchOutbox,
  HOUSEKEEPING_LOCK_KEY,
  PAUSED_UNTIL,
  runHousekeeping,
} from '../src/modules/integrations/delivery';
import { ADMIN_URL, ensureTemplate } from './db';
import { createTestContext, type TestContext } from './helpers';
import {
  fakeFetch,
  makeBooking,
  publicDns,
  resetWorkerState,
  setupIntegration,
  silentLogger,
} from './integrations-fixtures';

const ROOT = path.resolve(import.meta.dirname, '../..');

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx?.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pauses the first SELECT from `table` right after it returned, until `release()`. */
function gateAfterSelect(table: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const atGate = new Promise<void>((r) => (reached = r));
  const ids = new Set<unknown>();
  const plugin: KyselyPlugin = {
    transformQuery(a: PluginTransformQueryArgs): RootOperationNode {
      const node = a.node as { kind: string; from?: unknown };
      if (ids.size === 0 && node.kind === 'SelectQueryNode' && JSON.stringify(node.from).includes(table)) {
        ids.add(a.queryId);
      }
      return a.node;
    },
    async transformResult(a: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
      if (ids.has(a.queryId)) {
        reached();
        await gate;
      }
      return a.result;
    },
  };
  return { plugin, atGate, release };
}

describe('webhook deliveries vs. pausing / resuming the endpoint', () => {
  it('an endpoint resumed while dispatch runs never leaves the new deliveries parked', async () => {
    await resetWorkerState(ctx.db);
    const s = await setupIntegration(ctx, { is_active: false });
    await makeBooking(ctx.db, s.business, s.hall.id);
    const { plugin, atGate, release } = gateAfterSelect('integration_endpoints');
    const dispatching = dispatchOutbox(ctx.db.withPlugin(plugin) as Db, new Date());
    await atGate; // dispatch read is_active = false and has not committed yet
    const resume = ctx.app.inject({
      method: 'PATCH',
      url: apiPaths.endpoint(s.business.id, s.endpoint.id),
      headers: s.owner.headers,
      payload: { is_active: true },
    });
    await sleep(300);
    release();
    await dispatching;
    expect((await resume).statusCode).toBe(200);
    const rows = await ctx.db
      .selectFrom('webhook_deliveries')
      .select(['status', 'next_attempt_at'])
      .where('endpoint_id', '=', s.endpoint.id)
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.next_attempt_at.getTime()).toBeLessThan(PAUSED_UNTIL.getTime());
    const claimed = await claimDueDeliveries(ctx.db, new Date(Date.now() + 60_000), 10, 60_000, 8);
    expect(claimed.map((c) => c.url)).toContain(s.endpoint.url);
  });

  it('migration 004 repairs deliveries left parked on an active endpoint', async () => {
    await resetWorkerState(ctx.db);
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    await dispatchOutbox(ctx.db, new Date());
    await ctx.db
      .updateTable('webhook_deliveries')
      .set({ next_attempt_at: PAUSED_UNTIL })
      .where('endpoint_id', '=', s.endpoint.id)
      .execute();
    const repair = readFileSync(path.join(ROOT, 'backend/migrations/004_review3.sql'), 'utf8');
    const stmt = repair.slice(repair.lastIndexOf('UPDATE webhook_deliveries'));
    await sql.raw(stmt).execute(ctx.db);
    const row = await ctx.db
      .selectFrom('webhook_deliveries')
      .select('next_attempt_at')
      .where('endpoint_id', '=', s.endpoint.id)
      .executeTakeFirstOrThrow();
    expect(row.next_attempt_at.getTime()).toBeLessThan(PAUSED_UNTIL.getTime());
  });
});

describe('manual retry vs. a worker that outlived its lease', () => {
  it('the stale attempt cannot record its outcome over the retry', async () => {
    await resetWorkerState(ctx.db);
    const s = await setupIntegration(ctx);
    await makeBooking(ctx.db, s.business, s.hall.id);
    const t0 = new Date(Date.now() - 10 * 60_000);
    await dispatchOutbox(ctx.db, t0);
    const [stale] = await claimDueDeliveries(ctx.db, t0, 10, 65_000, 1); // lease long expired in real time
    expect(stale).toBeDefined();
    const retry = await ctx.app.inject({
      method: 'POST',
      url: apiPaths.deliveryRetry(s.business.id, stale!.id),
      headers: s.owner.headers,
    });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ status: 'pending', attempts: 0 });

    const { fetch } = fakeFetch(() => 500);
    const outcome = await attemptDelivery(
      {
        db: ctx.db,
        config: { ...ctx.config, WEBHOOK_MAX_ATTEMPTS: 1 },
        logger: silentLogger,
        fetch,
        now: () => new Date(),
        resolveHost: publicDns,
        random: () => 0.5,
      },
      stale!,
    );
    expect(outcome).toBe('lost');
    const row = await ctx.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('id', '=', stale!.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      status: 'pending',
      attempts: 0,
      claim_id: null,
      last_error: null,
      replay: true,
    });

    // The next claim is a clean attempt, not reported as a lost lease.
    const [next] = await claimDueDeliveries(ctx.db, new Date(), 10, 65_000, 8);
    expect(next?.id).toBe(stale!.id);
    const after = await ctx.db
      .selectFrom('webhook_deliveries')
      .select('last_error')
      .where('id', '=', stale!.id)
      .executeTakeFirstOrThrow();
    expect(after.last_error).toBeNull();
  });
});

describe('DB pool', () => {
  it('survives an idle connection killed by the server and serves the next query', async () => {
    const errors: Error[] = [];
    const db = createDb(ctx.config.DATABASE_URL, { max: 1, onIdleError: (e) => errors.push(e) });
    try {
      const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db);
      const pid = rows[0]!.pid;
      await sql`select pg_terminate_backend(${pid})`.execute(ctx.db);
      for (let i = 0; i < 50 && errors.length === 0; i += 1) await sleep(20);
      expect(errors).toHaveLength(1); // reported, not an unhandled 'error' event (which would kill the process)
      const again = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db);
      expect(again.rows[0]!.pid).not.toBe(pid);
    } finally {
      await db.destroy();
    }
  });

  it('sets statement and idle-in-transaction timeouts on every connection', async () => {
    const db = createDb(ctx.config.DATABASE_URL, { max: 1 });
    try {
      const { rows } = await sql<{ st: string; idle: string }>`
        select current_setting('statement_timeout') as st,
               current_setting('idle_in_transaction_session_timeout') as idle`.execute(db);
      expect(rows[0]).toEqual({ st: '30s', idle: '1min' });
      const custom = createDb(ctx.config.DATABASE_URL, { max: 1, statementTimeoutMs: 150 });
      try {
        await expect(sql`select pg_sleep(1)`.execute(custom)).rejects.toMatchObject({ code: '57014' });
      } finally {
        await custom.destroy();
      }
    } finally {
      await db.destroy();
    }
  });

  it('/api/health reports how far an open transaction holds the change feed back', async () => {
    const holder = new pg.Client({ connectionString: ctx.config.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('begin');
      await holder.query('select pg_current_xact_id()');
      await sleep(1600);
      const res = await ctx.app.inject({ method: 'GET', url: apiPaths.health });
      expect(res.json().change_feed_lag_sec).toBeGreaterThanOrEqual(1);
    } finally {
      await holder.query('rollback').catch(() => {});
      await holder.end();
    }
  });
});

describe('housekeeping', () => {
  it('purges in bounded batches until done', async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 3 * 86_400_000);
    await ctx.db.deleteFrom('otp_failures').execute();
    await ctx.db
      .insertInto('otp_failures')
      .values(
        Array.from({ length: 7 }, (_, i) => ({ phone: `+7999000${i}`, ip: '1.1.1.1', created_at: old })),
      )
      .execute();
    const statements: string[] = [];
    const counting = ctx.db.withPlugin({
      transformQuery(a: PluginTransformQueryArgs) {
        if (JSON.stringify(a.node).includes('"otp_failures"') && a.node.kind === 'DeleteQueryNode') {
          statements.push(a.node.kind);
        }
        return a.node;
      },
      async transformResult(a: PluginTransformResultArgs) {
        return a.result;
      },
    }) as Db;
    const res = await runHousekeeping(counting, now, 30, 2);
    expect(res?.retention.otpFailures).toBe(7);
    expect(statements).toHaveLength(4); // 2 + 2 + 2 + 1
    expect(await ctx.db.selectFrom('otp_failures').selectAll().execute()).toEqual([]);
  });

  it('only one replica purges at a time (advisory lock); the others skip', async () => {
    const other = new pg.Client({ connectionString: ctx.config.DATABASE_URL });
    await other.connect();
    try {
      await other.query('select pg_advisory_lock($1)', [HOUSEKEEPING_LOCK_KEY]);
      expect(await runHousekeeping(ctx.db, new Date(), 30)).toBeNull();
      await other.query('select pg_advisory_unlock($1)', [HOUSEKEEPING_LOCK_KEY]);
      expect(await runHousekeeping(ctx.db, new Date(), 30)).not.toBeNull();
    } finally {
      await other.end();
    }
  });
});

describe('test databases', () => {
  it('run on their own Postgres (not the demo cluster on 5433)', () => {
    expect(new URL(ADMIN_URL).port).not.toBe('5433');
  });

  it('templates of other migration sets are dropped', async () => {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
      await admin.query('DROP DATABASE IF EXISTS "hb_tpl_000000000000"');
      await admin.query('CREATE DATABASE "hb_tpl_000000000000"');
      const current = await ensureTemplate();
      const { rows } = await admin.query<{ datname: string }>(
        "select datname from pg_database where datname like 'hb\\_tpl\\_%'",
      );
      expect(rows.map((r) => r.datname)).toContain(current);
      expect(rows.map((r) => r.datname)).not.toContain('hb_tpl_000000000000');
    } finally {
      await admin.end();
    }
  });
});

describe('docker / nginx hardening', () => {
  const compose = JSON.parse(
    execFileSync('docker', ['compose', 'config', '--format', 'json'], {
      cwd: ROOT,
      env: { ...process.env, POSTGRES_PASSWORD: '' },
    }).toString(),
  ) as {
    services: Record<
      string,
      {
        ports?: { host_ip?: string; published?: string }[];
        restart?: string;
        healthcheck?: unknown;
        environment?: Record<string, string>;
        profiles?: string[];
      }
    >;
  };

  it('publishes Postgres (and every other port) on loopback only, except the web UI', () => {
    for (const [name, svc] of Object.entries(compose.services)) {
      if (name === 'web') continue;
      for (const p of svc.ports ?? []) expect(`${name}:${p.host_ip}`).toBe(`${name}:127.0.0.1`);
    }
    expect(compose.services.postgres!.ports).toEqual([expect.objectContaining({ host_ip: '127.0.0.1' })]);
  });

  it('takes the demo DB password from the environment (DB and every app service follow it)', () => {
    const withPw = JSON.parse(
      execFileSync('docker', ['compose', 'config', '--format', 'json'], {
        cwd: ROOT,
        env: { ...process.env, POSTGRES_PASSWORD: 'Zx9-custom-pw' },
      }).toString(),
    ) as typeof compose;
    expect(withPw.services.postgres!.environment!.POSTGRES_PASSWORD).toBe('Zx9-custom-pw');
    for (const name of ['backend', 'worker']) {
      expect(withPw.services[name]!.environment!.DATABASE_URL).toBe(
        'postgres://hb:Zx9-custom-pw@postgres:5432/hb',
      );
    }
  });

  it('restarts long-running services and health-checks the worker', () => {
    for (const name of ['postgres', 'backend', 'worker', 'mock-crm', 'web']) {
      expect(`${name}:${compose.services[name]!.restart}`).toBe(`${name}:unless-stopped`);
    }
    expect(compose.services.worker!.healthcheck).toBeDefined();
    expect(compose.services.worker!.environment!.WORKER_HEARTBEAT_FILE).toBeTruthy();
  });

  it('runs node containers as an unprivileged user without the test tree', () => {
    const dockerfile = readFileSync(path.join(ROOT, 'docker/node.Dockerfile'), 'utf8');
    const runtime = dockerfile.slice(dockerfile.lastIndexOf('FROM '));
    expect(runtime).toMatch(/^USER node$/m);
    expect(runtime).toMatch(/rm -rf backend\/test/);
  });

  it('nginx sends CSP / framing / sniffing / referrer headers in every location', () => {
    const conf = readFileSync(path.join(ROOT, 'docker/nginx.conf'), 'utf8');
    const locations = conf.split(/\n\s*location /).slice(1);
    expect(locations).toHaveLength(3);
    for (const loc of locations) {
      expect(loc).toMatch(/add_header X-Frame-Options DENY always;/);
      expect(loc).toMatch(/add_header Content-Security-Policy "[^"]*frame-ancestors 'none'[^"]*" always;/);
      expect(loc).toMatch(/add_header X-Content-Type-Options nosniff always;/);
      expect(loc).toMatch(/add_header Referrer-Policy strict-origin-when-cross-origin always;/);
    }
  });
});
