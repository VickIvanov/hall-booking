import { describe, expect, it } from 'vitest';
import { businessLocationLine } from './text';

describe('businessLocationLine', () => {
  const primary = { name: 'Основная', address: 'ул. Ленина, 1' };
  const second = { name: 'Вторая', address: 'пр. Мира, 5' };

  it('one location: its address (nothing when it has none)', () => {
    expect(businessLocationLine([primary])).toBe('ул. Ленина, 1');
    expect(businessLocationLine([{ name: 'Основная', address: null }])).toBeNull();
    expect(businessLocationLine([])).toBeNull();
  });

  it('several: the primary (first-created) one and how many there are — never just another one', () => {
    expect(businessLocationLine([primary, second])).toBe('Основная, ул. Ленина, 1 · всего 2 локации');
    // the primary has no address: still the primary, not the second location's address
    expect(businessLocationLine([{ name: 'Основная', address: null }, second, second, second, second])).toBe(
      'Основная · всего 5 локаций',
    );
  });
});
