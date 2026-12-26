import { vi } from 'vitest';

export interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}
export interface MockResponse {
  status?: number;
  body?: unknown;
}
type Handler = (req: MockRequest) => MockResponse | Promise<MockResponse>;

/**
 * Stubs global fetch with a route table keyed by "METHOD /path" (exact path, query ignored).
 * Unknown routes answer 404 so missing mocks are visible. `calls` records every request.
 */
export function mockApi(routes: Record<string, Handler>) {
  const calls: MockRequest[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const req: MockRequest = {
      method,
      path: url.pathname,
      query: url.searchParams,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(req);
    const handler = routes[`${method} ${url.pathname}`];
    const res = handler
      ? await handler(req)
      : {
          status: 404,
          body: { error: { code: 'NOT_FOUND', message: `no mock for ${method} ${url.pathname}` } },
        };
    const status = res.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(res.body ?? {}), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    calls,
    fetch: fetchMock,
    callsTo: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path),
  };
}

export const ok = (body: unknown): MockResponse => ({ status: 200, body });
export const apiError = (status: number, code: string, message = code, details?: unknown): MockResponse => ({
  status,
  body: { error: { code, message, details } },
});
