import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  apiPaths,
  type CreateHallBody,
  type HallDto,
  type HallListResponse,
  type PutWorkingHoursBody,
  type UpdateHallBody,
  type WorkingHoursResponse,
} from '@hb/shared';
import { api } from '../../api/client';
import { qk } from '../../api/queryKeys';

/** All halls of the business, including inactive ones (admin needs to see them). */
export function useHalls(bid: string) {
  return useQuery({
    queryKey: qk.halls(bid),
    queryFn: () => api.get<HallListResponse>(apiPaths.halls(bid), { include_inactive: true }),
    select: (d) => d.items,
  });
}

export function useHallMutations(bid: string) {
  const qc = useQueryClient();
  // Halls affect calendar, pricing and availability → refresh everything of the business.
  const invalidate = () => qc.invalidateQueries({ queryKey: qk.business(bid) });
  return {
    create: useMutation({
      mutationFn: (body: CreateHallBody) => api.post<HallDto>(apiPaths.halls(bid), body),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({ id, ...body }: UpdateHallBody & { id: string }) =>
        api.patch<HallDto>(apiPaths.hall(bid, id), body),
      onSuccess: invalidate,
    }),
    putWorkingHours: useMutation({
      mutationFn: ({ id, ...body }: PutWorkingHoursBody & { id: string }) =>
        api.put<WorkingHoursResponse>(apiPaths.hallWorkingHours(bid, id), body),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: (id: string) => api.delete(apiPaths.hall(bid, id)),
      onSuccess: invalidate,
      meta: { silent: true },
    }),
  };
}
