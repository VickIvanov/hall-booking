import { describe, expect, it } from 'vitest';
import { deliveryResponseView } from './labels';

const base = {
  status: 'failed' as const,
  attempts: 1,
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

  it('after a manual retry the counter says why it is 0 and the response is marked as the previous one', () => {
    const v = deliveryResponseView({ ...base, status: 'pending', attempts: 0, last_error: null });
    expect(v.afterManualRetry).toBe(true);
    expect(v.attemptsLabel).toBe('0 после ручного повтора');
    expect(v.statusText).toBe('до повтора: HTTP 401');
    expect(v.hint).toMatch(/секрет/);
  });

  it('a fresh pending delivery and transport errors are shown as they are', () => {
    const fresh = deliveryResponseView({
      status: 'pending',
      attempts: 0,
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
