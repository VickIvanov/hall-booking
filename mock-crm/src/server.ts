import { buildMockCrm } from './app';

const port = Number(process.env.MOCK_CRM_PORT ?? 4000);
const app = await buildMockCrm({
  targetApiUrl: process.env.MOCK_CRM_TARGET_API_URL ?? 'http://localhost:3000',
  logger: true,
  // Pre-configuration: the demo seed creates its endpoint with the same secret / id (defaults = backend config.ts
  // defaults, so the local dev loop works without a .env; compose passes them explicitly).
  config: {
    secret: process.env.MOCK_CRM_WEBHOOK_SECRET || 'whsec_demo_mock_crm_not_a_real_secret',
    endpoint_id: process.env.MOCK_CRM_ENDPOINT_ID || '7d1f0c4e-2b8a-4c3d-9e5f-6a7b8c9d0e1f',
  },
});
await app.listen({ port, host: '0.0.0.0' });
