/**
 * API-level setup for e2e specs that need their own isolated data: a fresh owner (random phone), a fresh business
 * and halls. Each spec creates its own so it can run concurrently with other specs against the same stack.
 */
import { type APIRequestContext, expect } from '@playwright/test';
import { apiLogin, randomPhone } from './helpers';

export interface BusinessDto {
  id: string;
  name: string;
  slug: string;
  timezone: string;
}
export interface HallDto {
  id: string;
  name: string;
}
export interface BookingDto {
  id: string;
  hall_id: string;
  status: 'pending' | 'confirmed' | 'cancelled';
  payment_status: 'unpaid' | 'paid' | 'refunded';
  starts_at: string;
  ends_at: string;
  version: number;
  total_price: number;
  source: 'admin' | 'client' | 'external';
  cancelled_by: string | null;
  client_name: string;
}

/** Unique-ish suffix for names (business names → slugs must not collide between runs / agents). */
export const uniqueTag = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

/** "YYYY-MM-DD" + "HH:MM" in Europe/Moscow (fixed UTC+3) → UTC ISO string. */
export const mskIso = (date: string, hm: string) => new Date(`${date}T${hm}:00+03:00`).toISOString();

export const everyDay = (opens_at: string, closes_at: string) =>
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens_at, closes_at }));

export class Owner {
  private constructor(
    readonly request: APIRequestContext,
    readonly token: string,
    readonly phone: string,
  ) {}

  static async create(request: APIRequestContext): Promise<Owner> {
    const phone = randomPhone();
    return new Owner(request, await apiLogin(request, phone), phone);
  }

  get headers() {
    return { Authorization: `Bearer ${this.token}` };
  }

  async post<T>(path: string, data: unknown, expected = [200, 201]): Promise<T> {
    const res = await this.request.post(`/api/v1${path}`, { headers: this.headers, data });
    expect(expected, `POST ${path} → ${res.status()} ${await res.text()}`).toContain(res.status());
    return (await res.json()) as T;
  }

  async patch<T>(path: string, data: unknown): Promise<T> {
    const res = await this.request.patch(`/api/v1${path}`, { headers: this.headers, data });
    expect(res.status(), `PATCH ${path} → ${await res.text()}`).toBe(200);
    return (await res.json()) as T;
  }

  async get<T>(path: string): Promise<T> {
    const res = await this.request.get(`/api/v1${path}`, { headers: this.headers });
    expect(res.status(), `GET ${path} → ${await res.text()}`).toBe(200);
    return (await res.json()) as T;
  }

  createBusiness(name: string) {
    return this.post<BusinessDto>('/businesses', { name }, [201]);
  }

  createHall(bid: string, body: Record<string, unknown>) {
    return this.post<HallDto>(`/businesses/${bid}/halls`, body, [201]);
  }
}
