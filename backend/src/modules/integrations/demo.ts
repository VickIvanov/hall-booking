import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LEAKED_DEMO_SECRET, type Config } from '../../config';
import type { DbOrTrx } from '../../db/index';
import { newWebhookSecret } from '../../lib/crypto';

export interface MockCrmLink {
  endpointId: string;
  secret: string;
}

/**
 * Seed helper: the demo business's webhook endpoint pointing at the mock CRM (fixed id MOCK_CRM_ENDPOINT_ID).
 * Idempotent. The secret is never a value from the repository: MOCK_CRM_WEBHOOK_SECRET when the operator sets one,
 * otherwise the endpoint's existing secret, otherwise a fresh random one. A secret equal to the formerly published
 * demo value is replaced. The URL follows env (local dev seed → docker).
 */
export async function ensureMockCrmEndpoint(
  db: DbOrTrx,
  config: Config,
  businessId: string,
): Promise<MockCrmLink> {
  const existing = await db
    .selectFrom('integration_endpoints')
    .select('secret')
    .where('id', '=', config.MOCK_CRM_ENDPOINT_ID)
    .executeTakeFirst();
  const secret =
    config.MOCK_CRM_WEBHOOK_SECRET ??
    (existing && existing.secret !== LEAKED_DEMO_SECRET ? existing.secret : newWebhookSecret());
  await db
    .insertInto('integration_endpoints')
    .values({
      id: config.MOCK_CRM_ENDPOINT_ID,
      business_id: businessId,
      name: 'Mock CRM (демо amoCRM)',
      url: config.MOCK_CRM_WEBHOOK_URL,
      secret,
    })
    .onConflict((oc) => oc.column('id').doUpdateSet({ url: config.MOCK_CRM_WEBHOOK_URL, secret }))
    .execute();
  return { endpointId: config.MOCK_CRM_ENDPOINT_ID, secret };
}

/** Hands the link to the mock CRM through a file on a volume only the two containers share (mode 600). */
export async function writeMockCrmLink(file: string, link: MockCrmLink): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ endpoint_id: link.endpointId, secret: link.secret }), {
    mode: 0o600,
  });
}
