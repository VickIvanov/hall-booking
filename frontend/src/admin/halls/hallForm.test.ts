import { describe, expect, it } from 'vitest';
import { emptyHallForm, formToCreateBody, formToUpdateBody, hallToForm, validateHallForm } from './hallForm';
import { hall, LOC } from '../test/fixtures';

describe('hall form', () => {
  it('requires name and price, checks min duration against the step', () => {
    const base = { ...emptyHallForm(LOC), name: 'Зал' };
    expect(validateHallForm(base)).toEqual({});
    expect(validateHallForm({ ...base, name: ' ' }).name).toBe('Укажите название зала');
    expect(validateHallForm({ ...base, base_price_per_hour: null }).base_price_per_hour).toBeDefined();
    expect(validateHallForm({ ...base, min_duration_min: 45, slot_step_min: 30 }).min_duration_min).toBe(
      'Должна быть кратна шагу (30 мин)',
    );
    expect(validateHallForm({ ...base, min_duration_min: 2 }).min_duration_min).toBeDefined();
    expect(validateHallForm({ ...base, capacity: 0 }).capacity).toBeDefined();
  });

  it('maps empty optional fields to null in the API body', () => {
    const body = formToCreateBody({ ...emptyHallForm(LOC), name: ' Малый ', description: '' });
    expect(body).toMatchObject({
      name: 'Малый',
      location_id: LOC,
      description: null,
      capacity: null,
      area_m2: null,
      base_price_per_hour: 150_000,
      min_duration_min: 60,
      slot_step_min: 30,
    });
    // no position given → the server appends the new hall (max + 1); an explicit one is sent
    expect(body).not.toHaveProperty('sort_order');
    expect(formToCreateBody({ ...emptyHallForm(LOC), name: 'З', sort_order: 2 }).sort_order).toBe(2);
    expect(formToUpdateBody({ ...emptyHallForm(LOC), name: 'З' }).sort_order).toBe(0);
  });

  it('round-trips a hall DTO', () => {
    const h = hall();
    const f = hallToForm(h);
    expect(f.name).toBe(h.name);
    expect(formToCreateBody(f)).toMatchObject({ capacity: 20, area_m2: 80, base_price_per_hour: 150_000 });
  });
});
