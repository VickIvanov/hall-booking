import { buildMockCrm } from './app';

const port = Number(process.env.MOCK_CRM_PORT ?? 4000);
const app = await buildMockCrm({
  targetApiUrl: process.env.MOCK_CRM_TARGET_API_URL ?? 'http://localhost:3000',
  logger: true,
});
await app.listen({ port, host: '0.0.0.0' });
