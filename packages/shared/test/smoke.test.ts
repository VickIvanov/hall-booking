import { describe, expect, it } from 'vitest';
import {
  AdminCreateBookingBody,
  ErrorResponse,
  apiPaths,
  hmToMinutes,
  minutesToHm,
  normalizePhone,
  WorkingHoursInterval,
} from '../src/index';
import { computeSignature, verifySignature } from '../src/webhook-signature';

describe('shared smoke', () => {
  it('normalizes Russian phone formats to E.164', () => {
    expect(normalizePhone('8 (999) 123-45-67')).toBe('+79991234567');
    expect(normalizePhone('+7 999 123 45 67')).toBe('+79991234567');
    expect(normalizePhone('9991234567')).toBe('+79991234567');
  });

  it('parses booking body with defaults and phone normalization', () => {
    const parsed = AdminCreateBookingBody.parse({
      hall_id: '7f1c4a9e-3b1d-4c55-9a43-2f0e6c1d8b10',
      starts_at: '2030-01-01T10:00:00Z',
      ends_at: '2030-01-01T11:00:00Z',
      client_name: 'Клиент',
      client_phone: '8 999 000 00 01',
    });
    expect(parsed.client_phone).toBe('+79990000001');
    expect(parsed.status).toBe('confirmed');
    expect(parsed.payment_status).toBe('unpaid');
  });

  it('validates working hours intervals (24:00 allowed, end after start)', () => {
    expect(
      WorkingHoursInterval.safeParse({ weekday: 1, opens_at: '09:00', closes_at: '24:00' }).success,
    ).toBe(true);
    expect(
      WorkingHoursInterval.safeParse({ weekday: 1, opens_at: '10:00', closes_at: '09:00' }).success,
    ).toBe(false);
    expect(
      WorkingHoursInterval.safeParse({ weekday: 8, opens_at: '10:00', closes_at: '11:00' }).success,
    ).toBe(false);
  });

  it('time helpers round-trip', () => {
    expect(hmToMinutes('24:00')).toBe(1440);
    expect(hmToMinutes('09:30:00')).toBe(570);
    expect(minutesToHm(570)).toBe('09:30');
  });

  it('error envelope and paths', () => {
    expect(ErrorResponse.safeParse({ error: { code: 'NOT_FOUND', message: 'x' } }).success).toBe(true);
    expect(apiPaths.halls('b1')).toBe('/api/v1/businesses/b1/halls');
  });

  it('webhook signatures verify and reject tampering / stale', () => {
    const now = 1_800_000_000;
    const sig = computeSignature('s3cret', now, '{"a":1}');
    expect(
      verifySignature({
        secret: 's3cret',
        rawBody: '{"a":1}',
        timestamp: String(now),
        signature: sig,
        nowSec: now,
      }),
    ).toEqual({ ok: true });
    expect(
      verifySignature({
        secret: 's3cret',
        rawBody: '{"a":2}',
        timestamp: String(now),
        signature: sig,
        nowSec: now,
      }).ok,
    ).toBe(false);
    expect(
      verifySignature({
        secret: 's3cret',
        rawBody: '{"a":1}',
        timestamp: String(now),
        signature: sig,
        nowSec: now + 301,
      }),
    ).toEqual({ ok: false, reason: 'stale' });
  });
});
