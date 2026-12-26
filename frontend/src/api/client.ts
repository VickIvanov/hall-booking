/**
 * Typed fetch wrapper. Usage (types come from @hb/shared):
 *   const halls = await api.get<HallListResponse>(apiPaths.halls(bid));
 *   const hall = await api.post<HallDto>(apiPaths.halls(bid), body satisfies CreateHallBody);
 * Errors: throws ApiError { status, code, message (Russian, user-facing), details }.
 */
import { ErrorResponse } from '@hb/shared';

export const TOKEN_STORAGE_KEY = 'hb.session';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function isApiError(err: unknown, code?: string): err is ApiError {
  return err instanceof ApiError && (code === undefined || err.code === code);
}

/** Field-level messages from a VALIDATION_ERROR `details` array (deduplicated, at most 3). */
export function validationMessages(details: unknown): string[] {
  if (!Array.isArray(details)) return [];
  const out: string[] = [];
  for (const item of details) {
    const msg = item && typeof item === 'object' ? (item as { message?: unknown }).message : undefined;
    if (typeof msg === 'string' && msg.trim() && !out.includes(msg.trim())) out.push(msg.trim());
  }
  return out.slice(0, 3);
}

/** Human-readable message for notifications. Validation errors show their field messages, not the bare title. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'VALIDATION_ERROR') {
      const fields = validationMessages(err.details);
      if (fields.length) return fields.join('; ');
    }
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return 'Неизвестная ошибка';
}

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}

let unauthorizedHandler: (() => void) | null = null;
/** AuthProvider registers a callback to drop the session when the API answers 401 to an authenticated request. */
export function onUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

type Query = Record<string, string | number | boolean | null | undefined>;

export interface RequestOptions {
  query?: Query;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

function buildUrl(path: string, query?: Query): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query))
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export async function apiFetch<T>(
  method: string,
  path: string,
  body?: unknown,
  opts: RequestOptions = {},
): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(buildUrl(path, opts.query), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK_ERROR', 'Нет соединения с сервером');
  }

  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }

  if (!res.ok) {
    const parsed = ErrorResponse.safeParse(data);
    if (res.status === 401 && token) unauthorizedHandler?.();
    if (parsed.success) {
      throw new ApiError(
        res.status,
        parsed.data.error.code,
        parsed.data.error.message,
        parsed.data.error.details,
      );
    }
    throw new ApiError(res.status, 'HTTP_ERROR', `Ошибка сервера (${res.status})`);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string, query?: Query, opts?: Omit<RequestOptions, 'query'>) =>
    apiFetch<T>('GET', path, undefined, { ...opts, query }),
  post: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
    apiFetch<T>('POST', path, body ?? {}, opts),
  put: <T>(path: string, body: unknown, opts?: RequestOptions) => apiFetch<T>('PUT', path, body, opts),
  patch: <T>(path: string, body: unknown, opts?: RequestOptions) => apiFetch<T>('PATCH', path, body, opts),
  delete: <T = void>(path: string, opts?: RequestOptions) => apiFetch<T>('DELETE', path, undefined, opts),
};
