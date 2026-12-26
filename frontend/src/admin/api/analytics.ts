import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { apiPaths, type AnalyticsResponse } from '@hb/shared';
import { api } from '../../api/client';
import { qk } from '../../api/queryKeys';

export function useAnalytics(bid: string, from: string, to: string) {
  return useQuery({
    queryKey: qk.analytics(bid, from, to),
    queryFn: () => api.get<AnalyticsResponse>(apiPaths.analytics(bid), { from, to }),
    placeholderData: keepPreviousData,
  });
}
