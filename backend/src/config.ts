import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().default('postgres://hb:hb@localhost:5433/hb'),
  PUBLIC_WEB_URL: z.string().default('http://localhost:8080'),
  PUBLIC_API_URL: z.string().default('http://localhost:8080'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  OTP_TEST_CODE: z.string().default('0000'),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  WEBHOOK_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(10_000),
  MOCK_CRM_WEBHOOK_URL: z.string().default('http://localhost:4000/webhooks/hall-booking'),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  return { ...EnvSchema.parse(env), ...overrides };
}
