/**
 * Calendar hall / location filter. With dozens of halls the day grid only fits a few columns, so the admin can
 * narrow it down; the choice lives in the URL (?location=…&halls=a,b) and is remembered per business.
 */
import type { HallDto } from '@hb/shared';

export interface CalendarFilter {
  locationId: string | null;
  hallIds: string[];
}

export const EMPTY_FILTER: CalendarFilter = { locationId: null, hallIds: [] };

const storageKey = (bid: string) => `hb.calendar-filter.${bid}`;

export function parseIdList(raw: string | null | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Filter from URL params; null when the URL says nothing (then the remembered one applies). */
export function filterFromParams(params: URLSearchParams): CalendarFilter | null {
  if (!params.has('location') && !params.has('halls')) return null;
  return { locationId: params.get('location') || null, hallIds: parseIdList(params.get('halls')) };
}

/** Writes the filter into URL params (removes empty keys). Mutates and returns `params`. */
export function writeFilterParams(params: URLSearchParams, f: CalendarFilter): URLSearchParams {
  if (f.locationId) params.set('location', f.locationId);
  else params.delete('location');
  if (f.hallIds.length) params.set('halls', f.hallIds.join(','));
  else params.delete('halls');
  return params;
}

export function loadStoredFilter(bid: string): CalendarFilter {
  try {
    const raw = localStorage.getItem(storageKey(bid));
    if (!raw) return EMPTY_FILTER;
    const v = JSON.parse(raw) as Partial<CalendarFilter>;
    return {
      locationId: typeof v.locationId === 'string' ? v.locationId : null,
      hallIds: Array.isArray(v.hallIds) ? v.hallIds.filter((x): x is string => typeof x === 'string') : [],
    };
  } catch {
    return EMPTY_FILTER;
  }
}

export function storeFilter(bid: string, f: CalendarFilter): void {
  try {
    if (!f.locationId && f.hallIds.length === 0) localStorage.removeItem(storageKey(bid));
    else localStorage.setItem(storageKey(bid), JSON.stringify(f));
  } catch {
    /* storage unavailable */
  }
}

/**
 * Halls shown as columns: active ones plus inactive halls that still have bookings that day, narrowed by location
 * and by the chosen halls. Unknown ids (deleted halls, another business) are ignored; if nothing would remain the
 * hall selection is dropped rather than showing an empty calendar.
 */
export function visibleHallsFor(
  halls: readonly HallDto[],
  filter: CalendarFilter,
  hallsWithBookings: ReadonlySet<string>,
): HallDto[] {
  const shown = halls.filter((h) => h.is_active || hallsWithBookings.has(h.id));
  const byLocation = filter.locationId ? shown.filter((h) => h.location_id === filter.locationId) : shown;
  if (filter.hallIds.length === 0) return byLocation;
  const picked = byLocation.filter((h) => filter.hallIds.includes(h.id));
  return picked.length > 0 ? picked : byLocation;
}
