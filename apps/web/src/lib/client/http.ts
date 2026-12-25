import type { ErrorEnvelope } from '../types';
import { navigate } from './navigate';

/*
 * Browser-side HTTP to the same-origin BFF (/bff/*). Cookies are HttpOnly, so
 * this code never handles a token. Every non-2xx response becomes an ApiError
 * carrying the backend's code and message unchanged.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly violations: { code: string; message: string }[] = [],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Called when the session has ended (401). Replaced in tests. */
let onUnauthorized: () => void = () => {
  if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
    navigate('/login?expired=1');
  }
};
export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

export async function errorFrom(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => null)) as Partial<ErrorEnvelope> | null;
  const e = body?.error;
  // Only an ended session (not e.g. a wrong password at sign-in) returns the user to the login page.
  if (response.status === 401 && e?.code === 'UNAUTHORIZED') onUnauthorized();
  return new ApiError(
    response.status,
    e?.code ?? (response.status >= 500 ? 'SERVICE_UNAVAILABLE' : 'REQUEST_FAILED'),
    e?.message ??
      (response.status >= 500
        ? 'The service is unavailable. Please try again.'
        : 'The request failed.'),
    e?.details ?? {},
    e?.violations ?? [],
  );
}

export async function request<T>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: init.method ?? 'GET',
      headers: init.body !== undefined ? { 'content-type': 'application/json' } : {},
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      credentials: 'same-origin',
      cache: 'no-store',
      ...(init.signal ? { signal: init.signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      'You appear to be offline. Check your connection and try again.',
    );
  }
  if (!response.ok) throw await errorFrom(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/** REST API through the BFF: /bff/api/<path> -> API /api/v1/<path>. */
export const api = <T>(path: string, init?: Parameters<typeof request>[1]) =>
  request<T>(`/bff/api/${path}`, init);
/** Agent through the BFF: /bff/agent/<path> -> agent /v1/<path>. */
export const agent = <T>(path: string, init?: Parameters<typeof request>[1]) =>
  request<T>(`/bff/agent/${path}`, init);
