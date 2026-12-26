import { describe, expect, it } from 'vitest';
import { buildMockCrm } from '../src/app';

describe('mock-crm smoke', () => {
  it('responds to health', async () => {
    const app = await buildMockCrm({ targetApiUrl: 'http://localhost:3000' });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
    await app.close();
  });
});
