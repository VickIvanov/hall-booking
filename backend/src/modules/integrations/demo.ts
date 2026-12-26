import type { Config } from '../../config';
import type { DbOrTrx } from '../../db/index';

/**
 * Seed helper: the demo business's webhook endpoint pointing at the mock CRM, with the fixed demo id + secret that
 * the mock CRM container also gets from env (MOCK_CRM_ENDPOINT_ID / MOCK_CRM_WEBHOOK_SECRET). Idempotent; re-syncs url + secret from env.
 */
export async function ensureMockCrmEndpoint(
  db: DbOrTrx,
  config: Config,
  businessId: string,
): Promise<string> {
  await db
    .insertInto('integration_endpoints')
    .values({
      id: config.MOCK_CRM_ENDPOINT_ID,
      business_id: businessId,
      name: 'Mock CRM (демо amoCRM)',
      url: config.MOCK_CRM_WEBHOOK_URL,
      secret: config.MOCK_CRM_WEBHOOK_SECRET,
    })
    .onConflict((oc) =>
      // Keep the demo loop working when the environment changes (local dev seed → docker): URL/secret follow env.
      oc
        .column('id')
        .doUpdateSet({ url: config.MOCK_CRM_WEBHOOK_URL, secret: config.MOCK_CRM_WEBHOOK_SECRET }),
    )
    .execute();
  return config.MOCK_CRM_ENDPOINT_ID;
}
