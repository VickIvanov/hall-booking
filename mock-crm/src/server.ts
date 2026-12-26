import { readFile, stat } from 'node:fs/promises';
import { buildMockCrm } from './app';
import type { MockConfig } from './state';

const port = Number(process.env.MOCK_CRM_PORT ?? 4000);
const sharedFile = process.env.MOCK_CRM_SHARED_FILE;

/**
 * The secret / endpoint id are never baked into the code: MOCK_CRM_WEBHOOK_SECRET / MOCK_CRM_ENDPOINT_ID from env,
 * or the link file the hall-booking seed writes (MOCK_CRM_SHARED_FILE). The file is a starting value: it is parsed
 * again only when its mtime changes (a re-seed or a rotated demo secret), and the app adds it as one more link
 * without replacing links configured via POST /api/config.
 */
let cached: { mtimeMs: number; link: Partial<MockConfig> | null } | null = null;
async function readLink(): Promise<Partial<MockConfig> | null> {
  if (!sharedFile) return null;
  const { mtimeMs } = await stat(sharedFile);
  if (cached?.mtimeMs === mtimeMs) return cached.link;
  const raw = JSON.parse(await readFile(sharedFile, 'utf8')) as { secret?: unknown; endpoint_id?: unknown };
  const link = {
    ...(typeof raw.secret === 'string' && { secret: raw.secret }),
    ...(typeof raw.endpoint_id === 'string' && { endpoint_id: raw.endpoint_id }),
  };
  cached = { mtimeMs, link };
  return link;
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
  // e.g. /crm when one public origin routes /crm/ to the mock (single-container Render image)
  basePath: process.env.MOCK_CRM_BASE_PATH,
});
await app.listen({ port, host: process.env.MOCK_CRM_HOST ?? '0.0.0.0' });
