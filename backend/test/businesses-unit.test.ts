import { describe, expect, it } from 'vitest';
import { isValidSlug, slugCandidate, slugify } from '../src/modules/businesses/slug';
import { assertNoOverlaps, sortIntervals } from '../src/modules/businesses/working-hours';
import { publicUrl } from '../src/modules/businesses/mappers';

describe('slugify', () => {
  it.each([
    ['Студия Ипанема (демо)', 'studiya-ipanema-demo'],
    ['Щёлково Жук Цирк Чай', 'schelkovo-zhuk-tsirk-chay'],
    ['  Dance --- Hall  ', 'dance-hall'],
    ['Café Ñandú', 'cafe-nandu'],
    ['Зал №1', 'zal-1'],
    ['Я', 'ya-studio'],
    ['ab', 'ab-studio'],
    ['!!!', 'studio'],
    ['', 'studio'],
  ])('%s → %s', (input, expected) => {
    expect(slugify(input)).toBe(expected);
    expect(isValidSlug(slugify(input))).toBe(true);
  });

  it('truncates long names to a valid 63-char slug without a trailing dash', () => {
    const s = slugify(`${'а'.repeat(62)} б`);
    expect(s.length).toBeLessThanOrEqual(63);
    expect(isValidSlug(s)).toBe(true);
    const long = slugify('x'.repeat(62) + '-y');
    expect(long).toBe('x'.repeat(62));
  });

  it('slugCandidate appends -n within 63 chars', () => {
    expect(slugCandidate('abc', 1)).toBe('abc');
    expect(slugCandidate('abc', 2)).toBe('abc-2');
    const c = slugCandidate('a'.repeat(63), 12);
    expect(c).toBe(`${'a'.repeat(60)}-12`);
    expect(isValidSlug(c)).toBe(true);
    // base whose cut point lands on a dash
    expect(slugCandidate(`${'a'.repeat(60)}-bbb`, 3)).toBe(`${'a'.repeat(60)}-3`);
  });
});

describe('working hours validation', () => {
  it('accepts touching and multi-day intervals, rejects overlaps', () => {
    expect(() =>
      assertNoOverlaps([
        { weekday: 1, opens_at: '12:00', closes_at: '24:00' },
        { weekday: 1, opens_at: '00:00', closes_at: '12:00' },
        { weekday: 2, opens_at: '00:00', closes_at: '24:00' },
      ]),
    ).not.toThrow();
    expect(() =>
      assertNoOverlaps([
        { weekday: 5, opens_at: '10:00', closes_at: '12:00' },
        { weekday: 5, opens_at: '08:00', closes_at: '10:01' },
      ]),
    ).toThrow(/пт: 08:00–10:01 и 10:00–12:00/);
  });

  it('sorts by weekday then opening time', () => {
    expect(
      sortIntervals([
        { weekday: 2, opens_at: '09:00', closes_at: '10:00' },
        { weekday: 1, opens_at: '18:00', closes_at: '24:00' },
        { weekday: 1, opens_at: '08:00', closes_at: '09:00' },
      ]).map((i) => `${i.weekday} ${i.opens_at}`),
    ).toEqual(['1 08:00', '1 18:00', '2 09:00']);
  });
});

describe('publicUrl', () => {
  it('joins without double slashes', () => {
    expect(publicUrl('http://localhost:8080/', 'abc')).toBe('http://localhost:8080/b/abc');
    expect(publicUrl('https://x.ru', 'abc')).toBe('https://x.ru/b/abc');
  });
});
