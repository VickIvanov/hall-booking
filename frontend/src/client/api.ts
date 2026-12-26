/** Public (no-auth) and client-cabinet API calls + query keys used by the client pages. */
import {
  apiPaths,
  type AvailabilityResponse,
  type ClientCreateBookingBody,
  type MyBookingDto,
  type MyBookingsQuery,
  type MyBookingsResponse,
  type MyCancelBody,
  type PublicBusinessDto,
  type QuoteBody,
  type QuoteResponse,
} from '@hb/shared';
import { api } from '../api/client';
import { qk } from '../api/queryKeys';

export type MyBookingsScope = NonNullable<MyBookingsQuery['scope']>;

export const clientApi = {
  business: (slug: string) => api.get<PublicBusinessDto>(apiPaths.publicBusiness(slug)),
  availability: (slug: string, date: string, hallId?: string) =>
    api.get<AvailabilityResponse>(apiPaths.publicAvailability(slug), { date, hall_id: hallId }),
  quote: (slug: string, body: QuoteBody) => api.post<QuoteResponse>(apiPaths.publicQuote(slug), body),
  createBooking: (slug: string, body: ClientCreateBookingBody) =>
    api.post<MyBookingDto>(apiPaths.publicBookings(slug), body),
  myBookings: (scope: MyBookingsScope) => api.get<MyBookingsResponse>(apiPaths.myBookings, { scope }),
  cancelMyBooking: (id: string, body: MyCancelBody) =>
    api.post<MyBookingDto>(apiPaths.myBookingCancel(id), body),
};

export const clientKeys = {
  business: (slug: string) => qk.publicBusiness(slug),
  availability: (slug: string, date: string) => qk.publicAvailability(slug, date),
  quote: (slug: string, body: QuoteBody) => [...qk.publicBusiness(slug), 'quote', body] as const,
  myBookings: (scope?: MyBookingsScope) => (scope ? ([...qk.myBookings, scope] as const) : qk.myBookings),
};
