import { describe, expect, it } from 'vitest';
import { presetSchedule } from '../lib/workingHours';
import {
  hallBodies,
  hallsStepValid,
  timezoneOptions,
  validateBusinessStep,
  validateHallsStep,
} from './model';
import { periodPresets } from '../analytics/periods';

describe('onboarding model', () => {
  it('validates the business step', () => {
    expect(validateBusinessStep('Студия', '')).toEqual({});
    expect(validateBusinessStep('', '').name).toBeDefined();
    expect(validateBusinessStep('Студия', 'Я').slug).toBeDefined();
    expect(validateBusinessStep('Студия', 'my-studio')).toEqual({});
  });

  it('validates halls: name, price, duplicates', () => {
    expect(
      validateHallsStep([
        { name: 'Зал 1', price: 100 },
        { name: '', price: 100 },
        { name: 'зал 1', price: 100 },
        { name: 'Зал 3', price: null },
      ]),
    ).toEqual([
      {},
      { name: 'Введите название зала' },
      { name: 'Залы с одинаковым названием' },
      { price: 'Укажите цену' },
    ]);
    // Both fields of one row are reported at once, each on its own input.
    expect(validateHallsStep([{ name: '', price: null }])).toEqual([
      { name: 'Введите название зала', price: 'Укажите цену' },
    ]);
    expect(hallsStepValid(validateHallsStep([{ name: 'A', price: 0 }]))).toBe(true);
  });

  it('builds hall bodies with the shared schedule', () => {
    const bodies = hallBodies(
      [
        { name: ' A ', price: 100_000 },
        { name: 'B', price: 0 },
      ],
      presetSchedule('weekdays-weekend'),
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ name: 'A', base_price_per_hour: 100_000, sort_order: 0 });
    expect(bodies[1]!.working_hours).toHaveLength(7);
  });

  it('offers Russian timezones first and keeps unknown current zone', () => {
    const opts = timezoneOptions('Mars/Base');
    expect(opts[1]!.value).toBe('Europe/Moscow');
    expect(opts.some((o) => o.value === 'Mars/Base')).toBe(true);
  });

  it('period presets', () => {
    const p = periodPresets('2030-03-15');
    expect(p[0]!.range).toEqual({ from: '2030-03-09', to: '2030-03-15' });
    expect(p[2]!.range).toEqual({ from: '2030-03-01', to: '2030-03-31' });
    expect(p[3]!.range).toEqual({ from: '2030-02-01', to: '2030-02-28' });
  });
});
