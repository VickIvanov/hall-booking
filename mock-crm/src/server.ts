import { readFile } from 'node:fs/promises';
import { buildMockCrm } from './app';
import type { MockConfig } from './state';

const port = Number(process.env.MOCK_CRM_PORT ?? 4000);
const sharedFile = process.env.MOCK_CRM_SHARED_FILE;

/**
 * The secret / endpoint id are never baked into the code: MOCK_CRM_WEBHOOK_SECRET / MOCK_CRM_ENDPOINT_ID from env,
 * or the link file the hall-booking seed writes (MOCK_CRM_SHARED_FILE, re-read on every request so a re-seed or a
 * rotated secret is picked up without a restart). Without either, it can still be configured via POST /api/config.
 */
async function readLink(): Promise<Partial<MockConfig> | null> {
  if (!sharedFile) return null;
  const raw = JSON.parse(await readFile(sharedFile, 'utf8')) as { secret?: unknown; endpoint_id?: unknown };
  return {
    ...(typeof raw.secret === 'string' && { secret: raw.secret }),
    ...(typeof raw.endpoint_id === 'string' && { endpoint_id: raw.endpoint_id }),
  };
}

const app = await buildMockCrm({
  targetApiUrl: process.env.MOCK_CRM_TARGET_API_URL ?? 'http://localhost:3000',
  logger: true,
  config: {
    secret: process.env.MOCK_CRM_WEBHOOK_SECRET || null,
    endpoint_id: process.env.MOCK_CRM_ENDPOINT_ID || null,
  },
  linkSource: sharedFile ? readLink : undefined,
  adminPassword: process.env.MOCK_CRM_ADMIN_PASSWORD || undefined,
});
await app.listen({ port, host: process.env.MOCK_CRM_HOST ?? '0.0.0.0' });
