import type { BusinessDto, HallDto, MemberRole, WorkingHoursInterval } from '@hb/shared';
import type { Business, Hall } from '../../db/types';
import { toIso } from '../../lib/mappers';

/** Absolute public booking link, e.g. http://localhost:8080/b/<slug>. */
export function publicUrl(publicWebUrl: string, slug: string): string {
  return `${publicWebUrl.replace(/\/+$/, '')}/b/${slug}`;
}

export function toBusinessDto(row: Business, role: MemberRole, publicWebUrl: string): BusinessDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    timezone: row.timezone,
    currency: 'RUB',
    cancel_policy_hours: row.cancel_policy_hours,
    created_at: toIso(row.created_at),
    role,
    public_url: publicUrl(publicWebUrl, row.slug),
  };
}

export function toHallDto(row: Hall, workingHours: WorkingHoursInterval[]): HallDto {
  return {
    id: row.id,
    location_id: row.location_id,
    name: row.name,
    description: row.description,
    capacity: row.capacity,
    area_m2: row.area_m2,
    base_price_per_hour: row.base_price_per_hour,
    min_duration_min: row.min_duration_min,
    slot_step_min: row.slot_step_min,
    is_active: row.is_active,
    sort_order: row.sort_order,
    working_hours: workingHours,
  };
}
