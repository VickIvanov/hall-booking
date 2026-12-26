/**
 * Single source of truth for API paths (relative to the origin). Used by the frontend client and backend tests.
 * Backend route modules register the same paths (prefix /api/v1 is applied in app.ts; route files use the part after it).
 */
export const API_PREFIX = '/api/v1';

const b = (bid: string) => `${API_PREFIX}/businesses/${bid}`;

export const apiPaths = {
  health: '/api/health',
  docs: '/api/docs',

  // auth.ts
  otpRequest: `${API_PREFIX}/auth/otp/request`,
  otpVerify: `${API_PREFIX}/auth/otp/verify`,
  me: `${API_PREFIX}/auth/me`,
  logout: `${API_PREFIX}/auth/logout`,

  // businesses.ts
  businesses: `${API_PREFIX}/businesses`,
  slugCheck: `${API_PREFIX}/businesses/slug-check`,
  business: (bid: string) => b(bid),
  locations: (bid: string) => `${b(bid)}/locations`,
  location: (bid: string, id: string) => `${b(bid)}/locations/${id}`,
  halls: (bid: string) => `${b(bid)}/halls`,
  hall: (bid: string, id: string) => `${b(bid)}/halls/${id}`,
  hallWorkingHours: (bid: string, id: string) => `${b(bid)}/halls/${id}/working-hours`,
  analytics: (bid: string) => `${b(bid)}/analytics`,

  // pricing.ts
  priceRules: (bid: string) => `${b(bid)}/price-rules`,
  priceRule: (bid: string, id: string) => `${b(bid)}/price-rules/${id}`,
  durationDiscounts: (bid: string) => `${b(bid)}/duration-discounts`,
  durationDiscount: (bid: string, id: string) => `${b(bid)}/duration-discounts/${id}`,
  promoCodes: (bid: string) => `${b(bid)}/promo-codes`,
  promoCode: (bid: string, id: string) => `${b(bid)}/promo-codes/${id}`,
  adminQuote: (bid: string) => `${b(bid)}/quote`,
  publicQuote: (slug: string) => `${API_PREFIX}/public/${slug}/quote`,

  // bookings.ts
  bookings: (bid: string) => `${b(bid)}/bookings`,
  booking: (bid: string, id: string) => `${b(bid)}/bookings/${id}`,
  bookingCancel: (bid: string, id: string) => `${b(bid)}/bookings/${id}/cancel`,
  bookingPaymentStatus: (bid: string, id: string) => `${b(bid)}/bookings/${id}/payment-status`,
  adminAvailability: (bid: string) => `${b(bid)}/availability`,
  series: (bid: string) => `${b(bid)}/series`,
  seriesItem: (bid: string, id: string) => `${b(bid)}/series/${id}`,
  seriesCancel: (bid: string, id: string) => `${b(bid)}/series/${id}/cancel`,
  publicBusiness: (slug: string) => `${API_PREFIX}/public/${slug}`,
  publicAvailability: (slug: string) => `${API_PREFIX}/public/${slug}/availability`,
  publicBookings: (slug: string) => `${API_PREFIX}/public/${slug}/bookings`,
  myBookings: `${API_PREFIX}/me/bookings`,
  myBookingCancel: (id: string) => `${API_PREFIX}/me/bookings/${id}/cancel`,

  // integrations.ts
  endpoints: (bid: string) => `${b(bid)}/integrations/endpoints`,
  endpoint: (bid: string, id: string) => `${b(bid)}/integrations/endpoints/${id}`,
  endpointSecret: (bid: string, id: string) => `${b(bid)}/integrations/endpoints/${id}/secret`,
  endpointRotateSecret: (bid: string, id: string) => `${b(bid)}/integrations/endpoints/${id}/rotate-secret`,
  deliveries: (bid: string) => `${b(bid)}/integrations/deliveries`,
  delivery: (bid: string, id: string) => `${b(bid)}/integrations/deliveries/${id}`,
  deliveryRetry: (bid: string, id: string) => `${b(bid)}/integrations/deliveries/${id}/retry`,
  inboundEvents: (bid: string) => `${b(bid)}/integrations/inbound-events`,
  apiKeys: (bid: string) => `${b(bid)}/integrations/api-keys`,
  apiKeyRevoke: (bid: string, id: string) => `${b(bid)}/integrations/api-keys/${id}/revoke`,
  inbound: (endpointId: string) => `${API_PREFIX}/integrations/inbound/${endpointId}`,
  externalBookings: `${API_PREFIX}/external/bookings`,
  externalBooking: (id: string) => `${API_PREFIX}/external/bookings/${id}`,
} as const;
