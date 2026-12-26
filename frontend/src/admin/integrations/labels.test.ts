import { describe, expect, it } from 'vitest';
import { deliveryResponseView, emptyEndpointForm, isMockCrmUrl, mockCrmEnv } from './labels';

const base = {
  status: 'failed' as const,
  attempts: 1,
  total_attempts: 1,
  manual_retries: 0,
  last_attempt_at: '2029-01-01T00:00:00Z',
  last_status_code: 401 as number | null,
  last_error: 'HTTP 401' as string | null,
};

describe('deliveryResponseView', () => {
  it('shows the status code once and explains 401/403 as a secret mismatch', () => {
    const v = deliveryResponseView(base);
    expect(v.statusText).toBe('HTTP 401');
    expect(v.error).toBeNull(); // «HTTP 401» is not repeated as error text
    expect(v.hint).toMatch(/Подпись отклонена.*секрет/);
    expect(v.attemptsLabel).toBe('1');
    expect(deliveryResponseView({ ...base, last_status_code: 403, last_error: 'HTTP 403' }).hint).toMatch(
      /секрет/,
    );
  });

  it('a manual retry keeps the history: earlier attempts are still counted, the response is marked as before it', () => {
    const v = deliveryResponseView({
      ...base,
      status: 'pending',
      attempts: 0,
      total_attempts: 8,
      manual_retries: 1,
    });
    expect(v.afterManualRetry).toBe(true);
    expect(v.attemptsLabel).toBe('8 попыток, затем ручной повтор');
    expect(v.statusText).toBe('до повтора: HTTP 401');
    expect(v.hint).toMatch(/секрет/);
    // attempts after the retry are added; several retries are counted
    expect(
      deliveryResponseView({ ...base, attempts: 1, total_attempts: 4, manual_retries: 1 }).attemptsLabel,
    ).toBe('3 попытки, затем ручной повтор + 1');
    expect(
      deliveryResponseView({ ...base, status: 'pending', attempts: 0, total_attempts: 2, manual_retries: 2 })
        .attemptsLabel,
    ).toBe('2 попытки, затем ручной повтор (×2)');
    // a transport error from before the retry is labelled too
    expect(
      deliveryResponseView({
        ...base,
        status: 'pending',
        attempts: 0,
        manual_retries: 1,
        last_status_code: null,
        last_error: 'Таймаут 5 с',
      }).error,
    ).toBe('до повтора: Таймаут 5 с');
  });

  it('a fresh pending delivery and transport errors are shown as they are', () => {
    const fresh = deliveryResponseView({
      status: 'pending',
      attempts: 0,
      total_attempts: 0,
      manual_retries: 0,
      last_attempt_at: null,
      last_status_code: null,
      last_error: null,
    });
    expect(fresh).toMatchObject({
      afterManualRetry: false,
      attemptsLabel: '0',
      statusText: null,
      hint: null,
    });
    const net = deliveryResponseView({ ...base, last_status_code: null, last_error: 'Таймаут 5 с' });
    expect(net).toMatchObject({ statusText: null, error: 'Таймаут 5 с', hint: null });
    expect(deliveryResponseView({ ...base, last_status_code: 502, last_error: 'HTTP 502' }).hint).toMatch(
      /внешней системы/,
    );
    expect(
      deliveryResponseView({ ...base, status: 'delivered', last_status_code: 200, last_error: null }).hint,
    ).toBeNull();
  });
});

describe('mock CRM presets follow the environment', () => {
  const deployed = {
    origin: 'https://hall-booking-pdds.onrender.com',
    hostname: 'hall-booking-pdds.onrender.com',
  };
  const local = { origin: 'http://localhost:8080', hostname: 'localhost' };

  it('on a deployment: one preset at <origin>/crm/, the default URL of a new endpoint', () => {
    const env = mockCrmEnv(deployed);
    expect(env.local).toBe(false);
    expect(env.uiUrl).toBe('https://hall-booking-pdds.onrender.com/crm/');
    expect(env.uiLabel).toBe('hall-booking-pdds.onrender.com/crm/');
    expect(env.presets.map((p) => p.url)).toEqual([
      'https://hall-booking-pdds.onrender.com/crm/webhooks/hall-booking',
    ]);
    expect(env.sameOrigin).toBe(deployed.origin);
    expect(emptyEndpointForm(env).url).toBe(
      'https://hall-booking-pdds.onrender.com/crm/webhooks/hall-booking',
    );
    expect(isMockCrmUrl(env.presets[0]!.url, deployed)).toBe(true);
    // another origin's /crm/ is not this deployment's mock
    expect(isMockCrmUrl('https://other.example.com/crm/webhooks/hall-booking', deployed)).toBe(false);
    expect(isMockCrmUrl('https://hall-booking-pdds.onrender.com/api/x', deployed)).toBe(false);
  });

  it('locally: docker and localhost presets, the mock page on :4000, an empty default URL', () => {
    for (const loc of [local, { origin: 'http://127.0.0.1:5173', hostname: '127.0.0.1' }]) {
      const env = mockCrmEnv(loc);
      expect(env.local).toBe(true);
      expect(env.uiUrl).toBe('http://localhost:4000');
      expect(env.presets.map((p) => p.url)).toEqual([
        'http://mock-crm:4000/webhooks/hall-booking',
        'http://localhost:4000/webhooks/hall-booking',
      ]);
      expect(env.sameOrigin).toBeNull();
      expect(emptyEndpointForm(env).url).toBe('');
      for (const p of env.presets) expect(isMockCrmUrl(p.url, loc)).toBe(true);
    }
    expect(isMockCrmUrl('https://crm.example.com/webhooks/hall-booking', local)).toBe(false);
  });
});
