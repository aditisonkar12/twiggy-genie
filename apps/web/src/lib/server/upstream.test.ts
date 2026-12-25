// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { readSessionToken, SESSION_COOKIE } from './session';
import {
  authenticate,
  isAllowed,
  logout,
  proxyAgent,
  proxyApi,
  sameOrigin,
  type UpstreamDeps,
} from './upstream';

const TOKEN = `tgt_${'a'.repeat(43)}`;
const HOST = 'genie.test';

function req(
  method: string,
  path: string,
  init: { body?: string; cookie?: string | null; origin?: string | null } = {},
) {
  const headers = new Headers({ host: HOST });
  if (init.cookie !== null) headers.set('cookie', init.cookie ?? `${SESSION_COOKIE}=${TOKEN}`);
  if (init.origin !== null && method !== 'GET')
    headers.set('origin', init.origin ?? `http://${HOST}`);
  return new Request(`http://${HOST}${path}`, {
    method,
    headers,
    ...(init.body ? { body: init.body } : {}),
  });
}

function deps(handler: (url: string, init: RequestInit) => Response) {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
    handler(String(url), init ?? {}),
  );
  const d: UpstreamDeps = {
    apiUrl: 'http://api.internal',
    agentUrl: 'http://agent.internal',
    secureCookies: true,
    fetch: fetchMock as unknown as typeof fetch,
  };
  return { d, fetchMock };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('sign-in moves the token into an HttpOnly cookie and never returns it', () => {
  it('login: Set-Cookie is HttpOnly, SameSite=Strict, Secure; the body has no token', async () => {
    const { d, fetchMock } = deps(() =>
      json(200, {
        token: TOKEN,
        tokenType: 'Bearer',
        expiresAt: '2027-01-01T00:00:00Z',
        user: { email: 'a@b.c' },
      }),
    );
    const res = await authenticate(
      d,
      req('POST', '/bff/auth/login', { body: '{"email":"a@b.c","password":"x"}', cookie: null }),
      'login',
    );
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=tgt_`));
    for (const flag of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/', 'Expires='])
      expect(cookie).toContain(flag);
    const body = await res.text();
    expect(body).not.toContain(TOKEN);
    expect(JSON.parse(body)).toEqual({
      authenticated: true,
      expiresAt: '2027-01-01T00:00:00Z',
      user: { email: 'a@b.c' },
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://api.internal/api/auth/login');
  });

  it('signup answers 201; the evaluation flow uses POST /api/eval/token unchanged', async () => {
    const { d, fetchMock } = deps(() =>
      json(201, { token: TOKEN, tokenType: 'Bearer', expiresAt: '2027-01-01T00:00:00Z', user: {} }),
    );
    expect(
      (
        await authenticate(
          d,
          req('POST', '/bff/auth/signup', { body: '{}', cookie: null }),
          'signup',
        )
      ).status,
    ).toBe(201);
    const ev = deps(() => json(200, { token: TOKEN }));
    const res = await authenticate(
      ev.d,
      req('POST', '/bff/auth/eval', { body: '{"diet":"veg","city":"Pune"}', cookie: null }),
      'eval',
    );
    expect(ev.fetchMock.mock.calls[0]?.[0]).toBe('http://api.internal/api/eval/token');
    expect(ev.fetchMock.mock.calls[0]?.[1]?.body).toBe('{"diet":"veg","city":"Pune"}');
    expect(res.headers.get('set-cookie')).toContain('HttpOnly');
    expect(await res.json()).toEqual({ authenticated: true });
    void fetchMock;
  });

  it('failures pass the backend error through and set no cookie', async () => {
    const { d } = deps(() =>
      json(401, {
        error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' },
      }),
    );
    const res = await authenticate(
      d,
      req('POST', '/bff/auth/login', { body: '{}', cookie: null }),
      'login',
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect((await res.json()).error.code).toBe('INVALID_CREDENTIALS');
    const limited = deps(() =>
      json(429, { error: { code: 'RATE_LIMITED', message: 'slow down' } }, { 'retry-after': '30' }),
    );
    const r2 = await authenticate(
      limited.d,
      req('POST', '/bff/auth/login', { body: '{}', cookie: null }),
      'login',
    );
    expect([r2.status, r2.headers.get('retry-after')]).toEqual([429, '30']);
  });

  it('logout revokes the token at the API and always clears the cookie', async () => {
    const { d, fetchMock } = deps(() => new Response(null, { status: 204 }));
    const res = await logout(d, req('POST', '/bff/auth/logout'));
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://api.internal/api/auth/logout');
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      `Bearer ${TOKEN}`,
    );
  });
});

describe('proxying', () => {
  it('forwards allowed API routes with the bearer token from the cookie, query included', async () => {
    const { d, fetchMock } = deps(() => json(200, { items: [] }));
    const res = await proxyApi(d, req('GET', '/bff/api/restaurants?limit=5'), 'restaurants');
    expect(res.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('http://api.internal/api/v1/restaurants?limit=5');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('does not expose preview or placement (Genie and its confirmation policy are the only way to order), nor auth/eval routes', () => {
    expect(isAllowed('api', 'POST', 'orders/preview')).toBe(false);
    expect(isAllowed('api', 'POST', 'orders')).toBe(false);
    expect(isAllowed('api', 'POST', 'orders/approve-high-value')).toBe(true);
    expect(isAllowed('api', 'POST', '../auth/login')).toBe(false);
    expect(isAllowed('api', 'GET', 'users/me/../../eval/token')).toBe(false);
    expect(isAllowed('agent', 'DELETE', 'conversations')).toBe(false);
  });

  it('answers 404 for routes that are not allow-listed without calling upstream', async () => {
    const { d, fetchMock } = deps(() => json(200, {}));
    expect(
      (await proxyApi(d, req('POST', '/bff/api/orders', { body: '{}' }), 'orders')).status,
    ).toBe(404);
    expect(
      (await proxyApi(d, req('POST', '/bff/api/orders/preview', { body: '{}' }), 'orders/preview'))
        .status,
    ).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires a session cookie and a same-origin Origin for state-changing requests (CSRF)', async () => {
    const { d, fetchMock } = deps(() => json(200, {}));
    expect((await proxyApi(d, req('GET', '/bff/api/cart', { cookie: null }), 'cart')).status).toBe(
      401,
    );
    expect(
      (
        await proxyApi(
          d,
          req('POST', '/bff/api/cart/items', { body: '{}', origin: 'https://evil.example' }),
          'cart/items',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await proxyApi(
          d,
          req('POST', '/bff/api/cart/items', { body: '{}', origin: null }),
          'cart/items',
        )
      ).status,
    ).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sameOrigin(req('GET', '/x', { origin: 'https://evil.example' }))).toBe(true);
  });

  it('a 401 from upstream clears the cookie (the session ended)', async () => {
    const { d } = deps(() =>
      json(401, { error: { code: 'UNAUTHORIZED', message: 'A valid bearer token is required.' } }),
    );
    const res = await proxyApi(d, req('GET', '/bff/api/users/me'), 'users/me');
    expect(res.status).toBe(401);
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/);
  });

  it('streams agent SSE responses through unchanged, with no-buffering headers', async () => {
    const sse = 'id: 1\nevent: message_start\ndata: {}\n\n';
    const { d, fetchMock } = deps(
      () =>
        new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        }),
    );
    const id = '00000000-0000-4000-8000-000000000000';
    const res = await proxyAgent(
      d,
      req('POST', `/bff/agent/conversations/${id}/messages`, { body: '{"message":"hi"}' }),
      `conversations/${id}/messages`,
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://agent.internal/v1/conversations/${id}/messages`,
    );
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{"message":"hi"}');
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(await res.text()).toBe(sse);
  });

  it('reports an unreachable backend as 502 without details', async () => {
    const { d } = deps(() => {
      throw new TypeError('connect ECONNREFUSED 10.0.0.5:4000');
    });
    const res = await proxyApi(d, req('GET', '/bff/api/cart'), 'cart');
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain('10.0.0.5');
  });
});

describe('forwarding headers are not trusted', () => {
  it('a client-supplied X-Forwarded-For is never passed upstream (no client-chosen rate-limit identity)', async () => {
    const { d, fetchMock } = deps(() => json(200, {}));
    const request = req('GET', '/bff/api/cart');
    request.headers.set('x-forwarded-for', '203.0.113.7');
    await proxyApi(d, request, 'cart');
    const sent = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(sent.get('x-forwarded-for')).toBeNull();
  });

  it('a spoofed X-Forwarded-Host cannot satisfy the Origin check; the configured APP_URL can', async () => {
    const evil = new Request('http://genie.test/bff/api/cart/items', {
      method: 'POST',
      headers: {
        host: 'genie.test',
        origin: 'https://evil.example',
        'x-forwarded-host': 'evil.example',
      },
    });
    expect(sameOrigin(evil)).toBe(false);
    const behindProxy = new Request('http://internal:3000/bff/api/cart/items', {
      method: 'POST',
      headers: { host: 'internal:3000', origin: 'https://genie.example.com' },
    });
    expect(sameOrigin(behindProxy)).toBe(false);
    expect(sameOrigin(behindProxy, 'https://genie.example.com')).toBe(true);
  });
});

describe('session cookie parsing', () => {
  it('accepts only well-formed tokens', () => {
    expect(
      readSessionToken(req('GET', '/', { cookie: `a=1; ${SESSION_COOKIE}=${TOKEN}; b=2` })),
    ).toBe(TOKEN);
    expect(
      readSessionToken(req('GET', '/', { cookie: `${SESSION_COOKIE}=not-a-token` })),
    ).toBeNull();
    expect(readSessionToken(req('GET', '/', { cookie: null }))).toBeNull();
  });
});
