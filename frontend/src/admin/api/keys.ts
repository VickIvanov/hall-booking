import { qk } from '../../api/queryKeys';

/** Admin-only query keys not covered by the shared `qk` factory (all nested under qk.business(bid)). */
export const adminKeys = {
  businessDetail: (bid: string) => [...qk.business(bid), 'detail'] as const,
  quote: (bid: string, body: object) => [...qk.business(bid), 'quote', body] as const,
  endpointSecret: (bid: string, id: string) => [...qk.endpoints(bid), id, 'secret'] as const,
  delivery: (bid: string, id: string) => [...qk.deliveries(bid), 'detail', id] as const,
  series: (bid: string, id: string) => [...qk.business(bid), 'series', id] as const,
  slugCheck: (slug: string) => ['slug-check', slug] as const,
};
