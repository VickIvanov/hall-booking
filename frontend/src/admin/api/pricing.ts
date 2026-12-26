import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  apiPaths,
  type CreateDurationDiscountBody,
  type CreatePriceRuleBody,
  type CreatePromoCodeBody,
  type DurationDiscountDto,
  type DurationDiscountListResponse,
  type PriceRuleDto,
  type PriceRuleListResponse,
  type PromoCodeDto,
  type PromoCodeListResponse,
  type UpdateDurationDiscountBody,
  type UpdatePriceRuleBody,
  type UpdatePromoCodeBody,
} from '@hb/shared';
import { api } from '../../api/client';
import { qk } from '../../api/queryKeys';

export function usePriceRules(bid: string) {
  return useQuery({
    queryKey: qk.priceRules(bid),
    queryFn: () => api.get<PriceRuleListResponse>(apiPaths.priceRules(bid)),
    select: (d) => d.items,
  });
}
export function useDurationDiscounts(bid: string) {
  return useQuery({
    queryKey: qk.durationDiscounts(bid),
    queryFn: () => api.get<DurationDiscountListResponse>(apiPaths.durationDiscounts(bid)),
    select: (d) => d.items,
  });
}
export function usePromoCodes(bid: string) {
  return useQuery({
    queryKey: qk.promoCodes(bid),
    queryFn: () => api.get<PromoCodeListResponse>(apiPaths.promoCodes(bid)),
    select: (d) => d.items,
  });
}

/** Generic CRUD mutations; prices affect quotes/availability, so the whole business cache is refreshed. */
function useCrud<TDto, TCreate, TUpdate>(
  bid: string,
  listPath: (bid: string) => string,
  itemPath: (bid: string, id: string) => string,
) {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: qk.business(bid) });
  return {
    create: useMutation({
      mutationFn: (body: TCreate) => api.post<TDto>(listPath(bid), body),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({ id, body }: { id: string; body: TUpdate }) => api.patch<TDto>(itemPath(bid, id), body),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: (id: string) => api.delete(itemPath(bid, id)),
      onSuccess: invalidate,
    }),
  };
}

export const usePriceRuleMutations = (bid: string) =>
  useCrud<PriceRuleDto, CreatePriceRuleBody, UpdatePriceRuleBody>(
    bid,
    apiPaths.priceRules,
    apiPaths.priceRule,
  );
export const useDiscountMutations = (bid: string) =>
  useCrud<DurationDiscountDto, CreateDurationDiscountBody, UpdateDurationDiscountBody>(
    bid,
    apiPaths.durationDiscounts,
    apiPaths.durationDiscount,
  );
export const usePromoMutations = (bid: string) =>
  useCrud<PromoCodeDto, CreatePromoCodeBody, UpdatePromoCodeBody>(
    bid,
    apiPaths.promoCodes,
    apiPaths.promoCode,
  );
