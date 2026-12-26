import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  apiPaths,
  type AdminCreateBookingBody,
  type AdminUpdateBookingBody,
  type BookingDto,
  type BookingListResponse,
  type CancelBookingBody,
  type CancelSeriesResponse,
  type CreateSeriesBody,
  type CreateSeriesResponse,
  type QuoteBody,
  type QuoteResponse,
  type SeriesDto,
  type UpdatePaymentStatusBody,
} from '@hb/shared';
import { useDebouncedValue } from '@mantine/hooks';
import { api } from '../../api/client';
import { qk } from '../../api/queryKeys';
import { adminKeys } from './keys';

export function useBookings(bid: string, range: { from: string; to: string }, includeCancelled: boolean) {
  return useQuery({
    queryKey: [...qk.bookings(bid, range), { includeCancelled }],
    queryFn: () =>
      api.get<BookingListResponse>(apiPaths.bookings(bid), {
        from: range.from,
        to: range.to,
        include_cancelled: includeCancelled ? 'true' : undefined,
      }),
    select: (d) => d.items,
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
}

export function useQuote(bid: string, body: QuoteBody | null) {
  return useQuery({
    queryKey: adminKeys.quote(bid, body ?? {}),
    queryFn: () => api.post<QuoteResponse>(apiPaths.adminQuote(bid), body),
    enabled: body !== null,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 10_000,
  });
}

/**
 * True while the quote on screen does not belong to the inputs on screen: the inputs changed and the debounce has
 * not fired yet, or the request for them is still running (the previous quote is kept as placeholder data).
 */
export function isQuoteStale(
  body: QuoteBody | null,
  debounced: QuoteBody | null,
  q: { isPlaceholderData: boolean; isFetching: boolean },
): boolean {
  if (body === null) return false;
  return JSON.stringify(body) !== JSON.stringify(debounced) || q.isPlaceholderData || q.isFetching;
}

/**
 * Debounced quote of the form's current inputs. `stale` drives the loading state: the caller shows a spinner and
 * dims the previous breakdown instead of presenting it as the price of the new inputs.
 */
export function useLiveQuote(bid: string, body: QuoteBody | null, delayMs = 300) {
  const [debounced] = useDebouncedValue(body, delayMs);
  const quote = useQuote(bid, debounced);
  return { quote, stale: isQuoteStale(body, debounced, quote) };
}

export function useSeries(bid: string, id: string | null) {
  return useQuery({
    queryKey: adminKeys.series(bid, id ?? ''),
    queryFn: () => api.get<SeriesDto>(apiPaths.seriesItem(bid, id!)),
    enabled: !!id,
  });
}

/** Booking mutations. Each refreshes bookings + availability + analytics of the business. */
export function useBookingMutations(bid: string) {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: qk.business(bid) });
  return {
    create: useMutation({
      mutationFn: (body: AdminCreateBookingBody) => api.post<BookingDto>(apiPaths.bookings(bid), body),
      // Settled, not success: a 409 SLOT_TAKEN means the grid is stale and must show the taken time.
      onSettled: invalidate,
      meta: { silent: true },
    }),
    createSeries: useMutation({
      mutationFn: (body: CreateSeriesBody) => api.post<CreateSeriesResponse>(apiPaths.series(bid), body),
      onSettled: invalidate,
      meta: { silent: true },
    }),
    update: useMutation({
      mutationFn: ({ id, ...body }: AdminUpdateBookingBody & { id: string }) =>
        api.patch<BookingDto>(apiPaths.booking(bid, id), body),
      onSettled: invalidate,
      meta: { silent: true },
    }),
    cancel: useMutation({
      mutationFn: ({ id, ...body }: CancelBookingBody & { id: string }) =>
        api.post<BookingDto>(apiPaths.bookingCancel(bid, id), body),
      onSettled: invalidate,
    }),
    cancelSeries: useMutation({
      mutationFn: ({ id, reason }: { id: string; reason?: string }) =>
        api.post<CancelSeriesResponse>(apiPaths.seriesCancel(bid, id), { reason }),
      onSettled: invalidate,
    }),
    payment: useMutation({
      mutationFn: ({ id, ...body }: UpdatePaymentStatusBody & { id: string }) =>
        api.patch<BookingDto>(apiPaths.bookingPaymentStatus(bid, id), body),
      onSettled: invalidate,
    }),
  };
}
