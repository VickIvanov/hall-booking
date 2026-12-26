import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  apiPaths,
  type BusinessDto,
  type CreateBusinessBody,
  type CreateLocationBody,
  type LocationDto,
  type LocationListResponse,
  type SlugCheckResponse,
  type UpdateBusinessBody,
  type UpdateLocationBody,
} from '@hb/shared';
import { api } from '../../api/client';
import { qk } from '../../api/queryKeys';
import { useAuth } from '../../auth/useAuth';
import { adminKeys } from './keys';

export function useBusiness(bid: string) {
  return useQuery({
    queryKey: adminKeys.businessDetail(bid),
    queryFn: () => api.get<BusinessDto>(apiPaths.business(bid)),
    staleTime: 60_000,
  });
}

export function useCreateBusiness() {
  const auth = useAuth();
  return useMutation({
    mutationFn: (body: CreateBusinessBody) => api.post<BusinessDto>(apiPaths.businesses, body),
    onSuccess: () => auth.refresh(),
  });
}

export function useUpdateBusiness(bid: string) {
  const qc = useQueryClient();
  const auth = useAuth();
  return useMutation({
    mutationFn: (body: UpdateBusinessBody) => api.patch<BusinessDto>(apiPaths.business(bid), body),
    onSuccess: async (data) => {
      qc.setQueryData(adminKeys.businessDetail(bid), data);
      await auth.refresh();
    },
  });
}

export function checkSlug(slug: string) {
  return api.get<SlugCheckResponse>(apiPaths.slugCheck, { slug });
}

export function useLocations(bid: string) {
  return useQuery({
    queryKey: qk.locations(bid),
    queryFn: () => api.get<LocationListResponse>(apiPaths.locations(bid)),
    select: (d) => d.items,
  });
}

export function useLocationMutations(bid: string) {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: qk.locations(bid) });
  return {
    create: useMutation({
      mutationFn: (body: CreateLocationBody) => api.post<LocationDto>(apiPaths.locations(bid), body),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({ id, ...body }: UpdateLocationBody & { id: string }) =>
        api.patch<LocationDto>(apiPaths.location(bid, id), body),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: (id: string) => api.delete(apiPaths.location(bid, id)),
      onSuccess: invalidate,
      meta: { silent: true },
    }),
  };
}
