/**
 * TanStack Query keys — always build keys here so invalidation is consistent across modules.
 * Invalidate everything of a business: queryClient.invalidateQueries({ queryKey: qk.business(bid) }).
 */
export const qk = {
  me: ['me'] as const,
  businesses: ['businesses'] as const,
  business: (bid: string) => ['business', bid] as const,
  locations: (bid: string) => ['business', bid, 'locations'] as const,
  halls: (bid: string) => ['business', bid, 'halls'] as const,
  hall: (bid: string, id: string) => ['business', bid, 'halls', id] as const,
  bookings: (bid: string, range?: { from: string; to: string; hall_id?: string }) =>
    range ? (['business', bid, 'bookings', range] as const) : (['business', bid, 'bookings'] as const),
  booking: (bid: string, id: string) => ['business', bid, 'booking', id] as const,
  adminAvailability: (bid: string, date: string) => ['business', bid, 'availability', date] as const,
  priceRules: (bid: string) => ['business', bid, 'price-rules'] as const,
  durationDiscounts: (bid: string) => ['business', bid, 'duration-discounts'] as const,
  promoCodes: (bid: string) => ['business', bid, 'promo-codes'] as const,
  analytics: (bid: string, from: string, to: string) => ['business', bid, 'analytics', from, to] as const,
  endpoints: (bid: string) => ['business', bid, 'endpoints'] as const,
  deliveries: (bid: string, filters?: object) =>
    filters
      ? (['business', bid, 'deliveries', filters] as const)
      : (['business', bid, 'deliveries'] as const),
  inboundEvents: (bid: string) => ['business', bid, 'inbound-events'] as const,
  apiKeys: (bid: string) => ['business', bid, 'api-keys'] as const,
  publicBusiness: (slug: string) => ['public', slug] as const,
  publicAvailability: (slug: string, date: string) => ['public', slug, 'availability', date] as const,
  myBookings: ['me', 'bookings'] as const,
};
