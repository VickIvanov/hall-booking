import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().default('postgres://hb:hb@localhost:5433/hb'),
  /**
   * TLS to Postgres: 'auto' (default) — whatever sslmode in DATABASE_URL says, and TLS for Render's external hosts
   * (*.render.com) that require it; 'require' — TLS with certificate verification; 'no-verify' — TLS without it;
   * 'disable' — plain TCP. Render's internal URL (host dpg-…-a) needs no TLS.
   */
  DATABASE_SSL: z.enum(['auto', 'require', 'no-verify', 'disable']).default('auto'),
  /** Per-statement limit of app connections, ms (0 = off). */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(30_000),
  /**
   * Idle-in-transaction limit of app connections, ms (0 = off). An open transaction holds back the cluster-wide xmin
   * that the external change feed waits for; this bounds how long a leaked one can stall it.
   */
  DB_IDLE_IN_TX_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(60_000),
  PUBLIC_WEB_URL: z.string().default('http://localhost:8080'),
  PUBLIC_API_URL: z.string().default('http://localhost:8080'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  OTP_TEST_CODE: z.string().default('0000'),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
  /**
   * Run the webhook worker inside the API process (single-container deployments such as the Render free plan, where
   * a second process costs RAM). Off by default: docker compose runs the worker as its own service.
   */
  RUN_WORKER_IN_PROCESS: z
    .enum(['0', '1', 'false', 'true', ''])
    .default('0')
    .transform((v) => v === '1' || v === 'true'),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  WEBHOOK_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(10_000),
  MOCK_CRM_WEBHOOK_URL: z.string().default('http://localhost:4000/webhooks/hall-booking'),
  /**
   * Demo loop with the mock CRM. The secret has NO default in code: the seed uses this one when given, otherwise it
   * keeps / generates a random secret and hands it to the mock CRM through MOCK_CRM_SHARED_FILE.
   */
  MOCK_CRM_WEBHOOK_SECRET: z.string().min(16).optional(),
  MOCK_CRM_ENDPOINT_ID: z.uuid().default('7d1f0c4e-2b8a-4c3d-9e5f-6a7b8c9d0e1f'),
  /** JSON file { endpoint_id, secret } the seed writes for the mock CRM (shared docker volume). */
  MOCK_CRM_SHARED_FILE: z.string().optional(),
  /**
   * Internal webhook targets that are allowed despite the SSRF guard (comma-separated URL prefixes).
   * Unset → only MOCK_CRM_WEBHOOK_URL (the demo mock CRM).
   */
  WEBHOOK_ALLOWED_URL_PREFIXES: z.string().optional(),
  /**
   * Fastify trustProxy: 'false' (direct exposure), a hop count ('1' behind one nginx) or comma-separated
   * addresses / CIDRs of the proxies. Never 'true': the client could then spoof X-Forwarded-For.
   */
  TRUST_PROXY: z
    .string()
    .default('false')
    .refine((v) => v !== 'true', 'TRUST_PROXY=true trusts client-supplied X-Forwarded-For; use a hop count'),
  /** Rate-limit counters: 'postgres' (shared by every API replica) or 'memory' (per process). */
  RATE_LIMIT_STORE: z.enum(['postgres', 'memory']).default('postgres'),
  /** Days to keep finished deliveries, dispatched outbox events and inbound events. */
  RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  /** Live future bookings one client may hold per business (self-service booking flood guard). */
  CLIENT_MAX_ACTIVE_BOOKINGS: z.coerce.number().int().positive().default(20),
  /**
   * New accounts one client address may create per hour (each account brings its own booking quota and session
   * limits). Raise it for load tests / e2e runs where every user signs up from one address.
   */
  SIGNUPS_PER_IP_PER_HOUR: z.coerce.number().int().positive().default(20),
  /** OTP codes one client address may request per 10 minutes across all phones. */
  OTP_REQUESTS_PER_IP: z.coerce.number().int().positive().default(60),
});

export type Config = z.infer<typeof EnvSchema>;

/** The secret once shipped in the repo as a default; refused in production. */
export const LEAKED_DEMO_SECRET = 'whsec_demo_mock_crm_not_a_real_secret';

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const config = { ...EnvSchema.parse(env), ...overrides };
  if (config.NODE_ENV === 'production' && config.MOCK_CRM_WEBHOOK_SECRET === LEAKED_DEMO_SECRET) {
    throw new Error(
      'MOCK_CRM_WEBHOOK_SECRET is the public demo value; set a random secret or leave it unset',
    );
  }
  return config;
}

/** Fastify `trustProxy` value from TRUST_PROXY. */
export function trustProxySetting(
  config: Pick<Config, 'TRUST_PROXY'>,
): boolean | string[] | ((address: string, hop: number) => boolean) {
  const v = config.TRUST_PROXY.trim();
  if (v === '' || v === 'false') return false;
  if (/^\d+$/.test(v)) {
    const hops = Number(v);
    return (_address, hop) => hop < hops;
  }
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Webhook URL policy (SSRF guard, see lib/url-guard.ts). */
export function webhookUrlPolicy(
  config: Pick<Config, 'WEBHOOK_ALLOWED_URL_PREFIXES' | 'MOCK_CRM_WEBHOOK_URL' | 'NODE_ENV'>,
): { allowedPrefixes: string[]; requireHttps: boolean } {
  const raw = config.WEBHOOK_ALLOWED_URL_PREFIXES ?? config.MOCK_CRM_WEBHOOK_URL;
  return {
    allowedPrefixes: raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    requireHttps: config.NODE_ENV === 'production',
  };
}
