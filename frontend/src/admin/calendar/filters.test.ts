import { describe, expect, it } from 'vitest';
import { hall, HALL_A, HALL_B, LOC } from '../test/fixtures';
import {
  EMPTY_FILTER,
  filterFromParams,
  loadStoredFilter,
  storeFilter,
  visibleHallsFor,
  writeFilterParams,
} from './filters';

const LOC2 = '55555555-5555-4555-8555-555555555555';
const HALL_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

describe('calendar filters', () => {
  const halls = [
    hall({ id: HALL_A, location_id: LOC }),
    hall({ id: HALL_B, location_id: LOC2, name: 'B' }),
    hall({ id: HALL_C, location_id: LOC2, name: 'C', is_active: false }),
  ];

  it('URL round trip', () => {
    expect(filterFromParams(new URLSearchParams('date=2030-01-01'))).toBeNull();
    const p = writeFilterParams(new URLSearchParams('date=2030-01-01'), {
      locationId: LOC2,
      hallIds: ['a', 'b'],
    });
    expect(p.get('halls')).toBe('a,b');
    expect(filterFromParams(p)).toEqual({ locationId: LOC2, hallIds: ['a', 'b'] });
    writeFilterParams(p, EMPTY_FILTER);
    expect(p.toString()).toBe('date=2030-01-01');
  });

  it('remembers the filter per business and survives junk in storage', () => {
    storeFilter('b1', { locationId: null, hallIds: [HALL_A] });
    expect(loadStoredFilter('b1')).toEqual({ locationId: null, hallIds: [HALL_A] });
    expect(loadStoredFilter('b2')).toEqual(EMPTY_FILTER);
    localStorage.setItem('hb.calendar-filter.b3', '{not json');
    expect(loadStoredFilter('b3')).toEqual(EMPTY_FILTER);
    storeFilter('b1', EMPTY_FILTER);
    expect(localStorage.getItem('hb.calendar-filter.b1')).toBeNull();
  });

  it('visible halls: active (or with bookings), by location, by picked halls', () => {
    const ids = (f: Parameters<typeof visibleHallsFor>[1], withB = new Set<string>()) =>
      visibleHallsFor(halls, f, withB).map((h) => h.id);
    expect(ids(EMPTY_FILTER)).toEqual([HALL_A, HALL_B]);
    expect(ids(EMPTY_FILTER, new Set([HALL_C]))).toEqual([HALL_A, HALL_B, HALL_C]);
    expect(ids({ locationId: LOC2, hallIds: [] })).toEqual([HALL_B]);
    expect(ids({ locationId: null, hallIds: [HALL_B] })).toEqual([HALL_B]);
    // stale ids never leave the calendar empty
    expect(ids({ locationId: LOC, hallIds: [HALL_B] })).toEqual([HALL_A]);
  });
});
