import type { CreateHallBody, HallDto, UpdateHallBody } from '@hb/shared';

export const SLOT_STEPS = [5, 10, 15, 20, 30, 60] as const;
export type SlotStepValue = (typeof SLOT_STEPS)[number];

export interface HallFormValues {
  name: string;
  location_id: string | null;
  description: string;
  capacity: number | '';
  area_m2: number | '';
  /** Kopecks. */
  base_price_per_hour: number | null;
  min_duration_min: number | '';
  slot_step_min: SlotStepValue;
  is_active: boolean;
  sort_order: number | '';
}

export function emptyHallForm(defaultLocationId: string | null): HallFormValues {
  return {
    name: '',
    location_id: defaultLocationId,
    description: '',
    capacity: '',
    area_m2: '',
    base_price_per_hour: 150_000,
    min_duration_min: 60,
    slot_step_min: 30,
    is_active: true,
    // Empty = the server puts the new hall at the end of the list.
    sort_order: '',
  };
}

export function hallToForm(h: HallDto): HallFormValues {
  return {
    name: h.name,
    location_id: h.location_id,
    description: h.description ?? '',
    capacity: h.capacity ?? '',
    area_m2: h.area_m2 ?? '',
    base_price_per_hour: h.base_price_per_hour,
    min_duration_min: h.min_duration_min,
    slot_step_min: (SLOT_STEPS as readonly number[]).includes(h.slot_step_min)
      ? (h.slot_step_min as SlotStepValue)
      : 30,
    is_active: h.is_active,
    sort_order: h.sort_order,
  };
}

/** Field errors (Russian). Mirrors server-side zod limits plus the step/min-duration relation. */
export function validateHallForm(v: HallFormValues): Partial<Record<keyof HallFormValues, string>> {
  const errors: Partial<Record<keyof HallFormValues, string>> = {};
  if (!v.name.trim()) errors.name = 'Укажите название зала';
  else if (v.name.trim().length > 120) errors.name = 'Не длиннее 120 символов';
  if (v.base_price_per_hour === null) errors.base_price_per_hour = 'Укажите базовую цену';
  if (v.capacity !== '' && (!Number.isInteger(v.capacity) || v.capacity <= 0))
    errors.capacity = 'Целое число больше нуля';
  if (v.area_m2 !== '' && v.area_m2 <= 0) errors.area_m2 = 'Больше нуля';
  if (v.min_duration_min === '') errors.min_duration_min = 'Укажите минимальную длительность';
  else if (v.min_duration_min < 5 || v.min_duration_min > 1440)
    errors.min_duration_min = 'От 5 минут до 24 часов';
  else if (v.min_duration_min % v.slot_step_min !== 0)
    errors.min_duration_min = `Должна быть кратна шагу (${v.slot_step_min} мин)`;
  return errors;
}

function common(v: HallFormValues) {
  return {
    name: v.name.trim(),
    description: v.description.trim() || null,
    capacity: v.capacity === '' ? null : v.capacity,
    area_m2: v.area_m2 === '' ? null : v.area_m2,
    base_price_per_hour: v.base_price_per_hour ?? 0,
    min_duration_min: v.min_duration_min === '' ? 60 : v.min_duration_min,
    slot_step_min: v.slot_step_min,
    is_active: v.is_active,
  };
}

export function formToCreateBody(v: HallFormValues): CreateHallBody {
  return {
    ...common(v),
    ...(v.sort_order !== '' ? { sort_order: v.sort_order } : {}),
    ...(v.location_id ? { location_id: v.location_id } : {}),
  };
}

export function formToUpdateBody(v: HallFormValues): UpdateHallBody {
  return {
    ...common(v),
    sort_order: v.sort_order === '' ? 0 : v.sort_order,
    ...(v.location_id ? { location_id: v.location_id } : {}),
  };
}
