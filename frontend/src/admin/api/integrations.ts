import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  apiPaths,
  type ApiKeyDto,
  type ApiKeyListResponse,
  type CreateApiKeyBody,
  type CreateApiKeyResponse,
  type CreateEndpointBody,
  type DeliveryListQuery,
  type DeliveryListResponse,
  type EndpointWithSecretDto,
  type InboundEventListResponse,
  type IntegrationEndpointDto,
  type IntegrationEndpointListResponse,
  type UpdateEndpointBody,
  type WebhookDeliveryDetailDto,
  type WebhookDeliveryDto,
} from '@hb/shared';
import { api } from '../../api/client';
import { qk } from '../../api/queryKeys';
import { adminKeys } from './keys';

export function useEndpoints(bid: string) {
  return useQuery({
    queryKey: qk.endpoints(bid),
    queryFn: () => api.get<IntegrationEndpointListResponse>(apiPaths.endpoints(bid)),
    select: (d) => d.items,
  });
}

export function useEndpointSecret(bid: string, id: string, enabled: boolean) {
  return useQuery({
    queryKey: adminKeys.endpointSecret(bid, id),
    queryFn: () => api.get<EndpointWithSecretDto>(apiPaths.endpointSecret(bid, id)),
    enabled,
    staleTime: Infinity,
  });
}

export function useEndpointMutations(bid: string) {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: qk.endpoints(bid) });
  return {
    create: useMutation({
      mutationFn: (body: CreateEndpointBody) =>
        api.post<EndpointWithSecretDto>(apiPaths.endpoints(bid), body),
      onSuccess: (data) => {
        qc.setQueryData(adminKeys.endpointSecret(bid, data.id), data);
        return invalidate();
      },
    }),
    update: useMutation({
      mutationFn: ({ id, body }: { id: string; body: UpdateEndpointBody }) =>
        api.patch<IntegrationEndpointDto>(apiPaths.endpoint(bid, id), body),
      onSuccess: invalidate,
    }),
    rotate: useMutation({
      mutationFn: (id: string) => api.post<EndpointWithSecretDto>(apiPaths.endpointRotateSecret(bid, id)),
      onSuccess: (data) => {
        qc.setQueryData(adminKeys.endpointSecret(bid, data.id), data);
        return invalidate();
      },
    }),
    remove: useMutation({
      mutationFn: (id: string) => api.delete(apiPaths.endpoint(bid, id)),
      onSuccess: invalidate,
    }),
  };
}

export type DeliveryFilters = Pick<DeliveryListQuery, 'endpoint_id' | 'status'>;

export function useDeliveries(bid: string, filters: DeliveryFilters) {
  return useQuery({
    queryKey: qk.deliveries(bid, filters),
    queryFn: () =>
      api.get<DeliveryListResponse>(apiPaths.deliveries(bid), {
        endpoint_id: filters.endpoint_id,
        status: filters.status,
        limit: 100,
      }),
    select: (d) => d.items,
    placeholderData: keepPreviousData,
    refetchInterval: 5_000,
  });
}

export function useDelivery(bid: string, id: string | null) {
  return useQuery({
    queryKey: adminKeys.delivery(bid, id ?? ''),
    queryFn: () => api.get<WebhookDeliveryDetailDto>(apiPaths.delivery(bid, id!)),
    enabled: !!id,
  });
}

export function useRetryDelivery(bid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<WebhookDeliveryDto>(apiPaths.deliveryRetry(bid, id)),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.deliveries(bid) }),
  });
}

export function useInboundEvents(bid: string) {
  return useQuery({
    queryKey: qk.inboundEvents(bid),
    queryFn: () => api.get<InboundEventListResponse>(apiPaths.inboundEvents(bid), { limit: 50 }),
    select: (d) => d.items,
    refetchInterval: 5_000,
  });
}

export function useApiKeys(bid: string) {
  return useQuery({
    queryKey: qk.apiKeys(bid),
    queryFn: () => api.get<ApiKeyListResponse>(apiPaths.apiKeys(bid)),
    select: (d) => d.items,
  });
}

export function useApiKeyMutations(bid: string) {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: qk.apiKeys(bid) });
  return {
    create: useMutation({
      mutationFn: (body: CreateApiKeyBody) => api.post<CreateApiKeyResponse>(apiPaths.apiKeys(bid), body),
      onSuccess: invalidate,
    }),
    revoke: useMutation({
      mutationFn: (id: string) => api.post<ApiKeyDto>(apiPaths.apiKeyRevoke(bid, id)),
      onSuccess: invalidate,
    }),
  };
}
