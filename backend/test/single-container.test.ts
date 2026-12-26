/**
 * Single-container deployment knobs (docker/render.Dockerfile): the in-process webhook worker flag, DATABASE_SSL and
 * the SSRF policy for a mock CRM reached through the service's own public URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, webhookUrlPolicy } from '../src/config';
import { pgConnection } from '../src/db/index';
import { webhookDestinationProblem } from '../src/lib/url-guard';
import { startInProcessWorker } from '../src/worker';
import { createTestContext, type TestContext } from './helpers';
import {
  fakeFetch,
  makeBooking,
  publicDns,
  resetWorkerState,
  setupIntegration,
  silentLogger,
} from './integrations-fixtures';

describe('RUN_WORKER_IN_PROCESS', () => {
  it('is off by default and parses 1/true/0/false', () => {
    expect(loadConfig({}).RUN_WORKER_IN_PROCESS).toBe(false);
    expect(loadConfig({ RUN_WORKER_IN_PROCESS: '' }).RUN_WORKER_IN_PROCESS).toBe(false);
    expect(loadConfig({ RUN_WORKER_IN_PROCESS: '0' }).RUN_WORKER_IN_PROCESS).toBe(false);
    expect(loadConfig({ RUN_WORKER_IN_PROCESS: 'false' }).RUN_WORKER_IN_PROCESS).toBe(false);
    expect(loadConfig({ RUN_WORKER_IN_PROCESS: '1' }).RUN_WORKER_IN_PROCESS).toBe(true);
    expect(loadConfig({ RUN_WORKER_IN_PROCESS: 'true' }).RUN_WORKER_IN_PROCESS).toBe(true);
    expect(() => loadConfig({ RUN_WORKER_IN_PROCESS: 'yes' })).toThrow();
  });
});

describe('in-process webhook worker', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await createTestContext({ WORKER_POLL_INTERVAL_MS: 20 });
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetWorkerState(ctx.db);
  });

  it('is not started when the flag is off', () => {
    const worker = startInProcessWorker({
      db: ctx.db,
      config: { ...ctx.config, RUN_WORKER_IN_PROCESS: false },
      logger: silentLogger,
    });
    expect(worker).toBeNull();
  });

  it('when on, runs continuously next to the API and delivers new bookings until stopped', async () => {
    const s = await setupIntegration(ctx);
    const sink = fakeFetch();
    const worker = startInProcessWorker({
      db: ctx.db,
      config: { ...ctx.config, RUN_WORKER_IN_PROCESS: true },
      logger: silentLogger,
      fetch: sink.fetch,
      resolveHost: publicDns,
      housekeeping: false,
    });
    expect(worker).not.toBeNull();
    try {
      const booking = await makeBooking(ctx.db, s.business, s.hall.id);
      const deadline = Date.now() + 10_000;
      while (sink.requests.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(sink.requests).toHaveLength(1);
      expect(sink.requests[0]!.url).toBe('http://crm.test/webhooks');
      expect(sink.requests[0]!.payload).toMatchObject({
        type: 'booking.created',
        data: { booking: { id: booking.id } },
      });
    } finally {
      await worker!.stop();
    }
    // Stopped: later events stay in the outbox.
    await makeBooking(ctx.db, s.business, s.hall.id);
    await new Promise((r) => setTimeout(r, 150));
    expect(sink.requests).toHaveLength(1);
  });
});

describe('pgConnection (DATABASE_SSL)', () => {
  const internal = 'postgres://hb:pw@dpg-abc123-a/hb';
  const external = 'postgres://hb:pw@dpg-abc123-a.frankfurt-postgres.render.com/hb';

  it('auto: internal / local URLs stay plain, Render external hosts get verified TLS, sslmode in the URL wins', () => {
    expect(pgConnection(internal)).toEqual({ connectionString: internal });
    expect(pgConnection('postgres://hb:hb@localhost:5433/hb')).toEqual({
      connectionString: 'postgres://hb:hb@localhost:5433/hb',
    });
    expect(pgConnection(external)).toEqual({ connectionString: external, ssl: { rejectUnauthorized: true } });
    expect(pgConnection(`${external}?sslmode=no-verify`)).toEqual({
      connectionString: `${external}?sslmode=no-verify`,
    });
  });

  it('explicit modes override the URL', () => {
    expect(pgConnection(`${internal}?sslmode=disable`, 'require')).toEqual({
      connectionString: internal,
      ssl: { rejectUnauthorized: true },
    });
    expect(pgConnection(external, 'no-verify')).toEqual({
      connectionString: external,
      ssl: { rejectUnauthorized: false },
    });
    expect(pgConnection(`${external}?sslmode=require&application_name=x`, 'disable')).toEqual({
      connectionString: `${external}?application_name=x`,
      ssl: false,
    });
  });

  it('config accepts only the known modes', () => {
    expect(loadConfig({}).DATABASE_SSL).toBe('auto');
    expect(loadConfig({ DATABASE_SSL: 'no-verify' }).DATABASE_SSL).toBe('no-verify');
    expect(() => loadConfig({ DATABASE_SSL: 'yes' })).toThrow();
  });
});

describe('SSRF policy for the self-hosted mock CRM (public URL + /crm/webhooks/...)', () => {
  const config = loadConfig({
    NODE_ENV: 'production',
    MOCK_CRM_WEBHOOK_URL: 'https://hb-demo.onrender.com/crm/webhooks/hall-booking',
  });
  const policy = webhookUrlPolicy(config);
  const privateDns = async () => ['10.0.0.5'];

  it('allows exactly the demo webhook path on the own public origin', async () => {
    expect(
      await webhookDestinationProblem(
        'https://hb-demo.onrender.com/crm/webhooks/hall-booking',
        policy,
        privateDns,
      ),
    ).toBeNull();
  });

  it('does not open the rest of the own origin or plain http', async () => {
    for (const url of [
      'https://hb-demo.onrender.com/crm/api/reset',
      'https://hb-demo.onrender.com/api/v1/businesses',
      'http://hb-demo.onrender.com/crm/webhooks/hall-booking',
    ]) {
      expect(await webhookDestinationProblem(url, policy, privateDns), url).not.toBeNull();
    }
  });
});
