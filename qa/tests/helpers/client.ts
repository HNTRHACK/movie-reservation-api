import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function loadEnv() {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const value = line.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

loadEnv();

export const API_BASE_URL = (process.env.API_BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
export const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'admin@example.com';
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'Admin@12345';

export interface ApiResponse<T = any> {
  status: number;
  headers: Headers;
  data: T;
  rawText: string;
}

export async function apiRequest<T = any>(
  method: string,
  path: string,
  options: {
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
    query?: Record<string, string | number | boolean | undefined>;
  } = {}
): Promise<ApiResponse<T>> {
  const url = new URL(`${API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`);
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  }

  const headers: Record<string, string> = {
    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers ?? {}),
  };

  const res = await fetch(url.toString(), {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const rawText = await res.text();
  let data: any = rawText;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    // keep rawText
  }

  return { status: res.status, headers: res.headers, data, rawText };
}

export function uniqueEmail(prefix = 'qa'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

export function extractToken(data: any): string | undefined {
  return data?.token ?? data?.accessToken ?? data?.access_token ?? data?.data?.token;
}

export function extractUser(data: any): any {
  return data?.user ?? data?.data?.user ?? data;
}

export function extractId(data: any): string | number | undefined {
  return data?.id ?? data?.data?.id ?? data?.movie?.id ?? data?.showtime?.id ?? data?.hall?.id ?? data?.reservation?.id ?? data?.genre?.id;
}

export function extractList(data: any, keys: string[] = ['items', 'data', 'results', 'movies', 'showtimes', 'reservations', 'seats', 'halls', 'genres', 'users']): any[] {
  if (Array.isArray(data)) return data;
  for (const key of keys) {
    if (Array.isArray(data?.[key])) return data[key];
  }
  return [];
}

export async function signupUser(
  overrides: { name?: string; email?: string; password?: string; [k: string]: unknown } = {}
) {
  const email = overrides.email ?? uniqueEmail('user');
  const password = overrides.password ?? 'UserPass@123';
  const name = overrides.name ?? 'QA User';
  const res = await apiRequest('POST', '/auth/signup', {
    body: { name, email, password, ...overrides },
  });
  return { res, email, password, name, token: extractToken(res.data), user: extractUser(res.data) };
}

export async function loginUser(email: string, password: string) {
  const res = await apiRequest('POST', '/auth/login', {
    body: { email, password },
  });
  return { res, token: extractToken(res.data), user: extractUser(res.data) };
}

export async function loginAdmin() {
  const { res, token, user } = await loginUser(ADMIN_EMAIL, ADMIN_PASSWORD);
  if (res.status !== 200 || !token) {
    throw new Error(`Admin login failed (${res.status}): ${res.rawText}`);
  }
  return { token, user };
}

/** Halls generate their own seat grid: totalRows x seatsPerRow, all 'regular' unless premium/recliner rows are given. */
export async function createHall(
  token: string,
  opts: { name?: string; totalRows: number; seatsPerRow: number; premiumRows?: number; reclinerRows?: number },
) {
  return apiRequest('POST', '/admin/halls', {
    token,
    body: { name: `QA Hall ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, ...opts },
  });
}

/** GET /showtimes groups showtimes under each movie; this flattens them into one list. */
export function flattenShowtimes(data: any): any[] {
  return extractList(data).flatMap((movie: any) => movie.showtimes ?? []);
}

/** Calendar date (YYYY-MM-DD) of an instant in the API's default zone, Asia/Kolkata. */
export function istDate(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso));
}
