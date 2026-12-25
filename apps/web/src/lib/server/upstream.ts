import { clearedSessionCookie, readSessionToken, sessionCookie } from './session';

/*
 * Backend-for-frontend forwarding. The browser calls same-origin /bff/* routes;
 * these attach the bearer token from the HttpOnly cookie and forward to the
 * REST API or the agent. No business logic lives here: requests and responses
 * pass through unchanged (status, JSON body, SSE stream), except that tokens
 * are moved between the cookie and the Authorization header.
 */

export interface UpstreamDeps {
  apiUrl: string;
  agentUrl: string;
  secureCookies: boolean;
  /** APP_URL: the public origin of the web app (accepted by the Origin check). */
  appUrl?: string;
  fetch?: typeof fetch;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });

export const bffError = (
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
) => json(status, { error: { code, message } }, headers);

/**
 * CSRF defence for state-changing requests (on top of SameSite=Strict): the
 * Origin header must be present and name this server, either its configured
 * public URL (APP_URL) or the Host it was reached on. Client-controllable
 * forwarding headers (X-Forwarded-Host) are not consulted.
 */
export function sameOrigin(request: Request, appUrl?: string): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  const origin = request.headers.get('origin');
  if (!origin) return false;
  const allowed = new Set<string>();
  const host = request.headers.get('host');
  if (host) allowed.add(host);
  if (appUrl) {
    try {
      allowed.add(new URL(appUrl).host);
    } catch {
      /* invalid APP_URL is rejected at startup */
    }
  }
  try {
    return allowed.has(new URL(origin).host);
  } catch {
    return false;
  }
}

/** REST routes the browser may reach through /bff/api/*: the authenticated /api/v1 surface only. */
const API_ALLOW: { method: string; pattern: RegExp }[] = [
  { method: 'GET', pattern: /^users\/me$/ },
  { method: 'PATCH', pattern: /^users\/me$/ },
  { method: 'GET', pattern: /^users\/me\/addresses$/ },
  { method: 'POST', pattern: /^users\/me\/addresses$/ },
  { method: 'PATCH', pattern: /^users\/me\/addresses\/[0-9a-f-]{36}$/ },
  { method: 'DELETE', pattern: /^users\/me\/addresses\/[0-9a-f-]{36}$/ },
  { method: 'POST', pattern: /^users\/me\/addresses\/[0-9a-f-]{36}\/default$/ },
  { method: 'GET', pattern: /^restaurants$/ },
  { method: 'GET', pattern: /^restaurants\/R\d{3,}$/ },
  { method: 'GET', pattern: /^restaurants\/R\d{3,}\/menu$/ },
  { method: 'GET', pattern: /^cart$/ },
  { method: 'DELETE', pattern: /^cart$/ },
  { method: 'POST', pattern: /^cart\/items$/ },
  { method: 'PATCH', pattern: /^cart\/items\/[0-9a-f-]{36}$/ },
  { method: 'DELETE', pattern: /^cart\/items\/[0-9a-f-]{36}$/ },
  { method: 'POST', pattern: /^cart\/switch-restaurant$/ },
  { method: 'POST', pattern: /^orders\/approve-high-value$/ },
  { method: 'GET', pattern: /^orders$/ },
  { method: 'GET', pattern: /^orders\/[0-9a-f-]{36}$/ },
  { method: 'GET', pattern: /^orders\/[0-9a-f-]{36}\/track$/ },
  { method: 'POST', pattern: /^orders\/[0-9a-f-]{36}\/cancel$/ },
];
// Deliberately absent: POST orders/preview and POST orders (placement). Previews
// and placement go through Genie, whose confirmation policy is authoritative.

/** Agent routes reachable through /bff/agent/*. */
const AGENT_ALLOW: { method: string; pattern: RegExp }[] = [
  { method: 'GET', pattern: /^conversations$/ },
  { method: 'POST', pattern: /^conversations$/ },
  { method: 'GET', pattern: /^conversations\/[0-9a-f-]{36}$/ },
  { method: 'POST', pattern: /^conversations\/[0-9a-f-]{36}\/messages$/ },
];

export function isAllowed(list: 'api' | 'agent', method: string, path: string): boolean {
  return (list === 'api' ? API_ALLOW : AGENT_ALLOW).some(
    (r) => r.method === method && r.pattern.test(path),
  );
}

const FORWARD_RESPONSE_HEADERS = ['content-type', 'retry-after', 'x-request-id'];

async function forward(
  deps: UpstreamDeps,
  request: Request,
  target: string,
  token: string,
  stream: boolean,
): Promise<Response> {
  const doFetch = deps.fetch ?? fetch;
  const hasBody =
    request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'DELETE';
  const body = hasBody ? await request.text() : undefined;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: stream ? 'text/event-stream, application/json' : 'application/json',
  };
  if (body !== undefined && body.length > 0) headers['content-type'] = 'application/json';
  // X-Forwarded-For is deliberately NOT forwarded: a browser can set it to any
  // value (Next.js keeps a client-supplied one), so passing it on would let a
  // client choose its own rate-limit identity wherever TRUST_PROXY is enabled.

  let upstream: Response;
  try {
    upstream = await doFetch(target, {
      method: request.method,
      headers,
      ...(body !== undefined && body.length > 0 ? { body } : {}),
      // Client disconnect aborts the upstream request (the agent then cancels the turn).
      signal: request.signal,
      cache: 'no-store',
      redirect: 'manual',
    });
  } catch {
    if (request.signal.aborted) return bffError(499, 'CLIENT_CLOSED', 'The request was cancelled.');
    return bffError(
      502,
      'UPSTREAM_UNAVAILABLE',
      'The service is unavailable. Please try again shortly.',
    );
  }

  const out = new Headers({ 'cache-control': 'no-store' });
  for (const name of FORWARD_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  if (upstream.status === 401) {
    // The token is no longer valid: drop the cookie so the app returns to login.
    out.append('set-cookie', clearedSessionCookie({ secure: deps.secureCookies }));
  }
  if (out.get('content-type')?.startsWith('text/event-stream')) {
    out.set('cache-control', 'no-cache, no-store, no-transform');
    out.set('x-accel-buffering', 'no');
  }
  return new Response(upstream.status === 204 ? null : upstream.body, {
    status: upstream.status,
    headers: out,
  });
}

/** /bff/api/<path> -> API_URL/api/v1/<path> */
export async function proxyApi(
  deps: UpstreamDeps,
  request: Request,
  path: string,
): Promise<Response> {
  if (!sameOrigin(request, deps.appUrl))
    return bffError(403, 'FORBIDDEN', 'Cross-site request refused.');
  if (!isAllowed('api', request.method, path))
    return bffError(404, 'NOT_FOUND', 'Route not found.');
  const token = readSessionToken(request);
  if (!token) return bffError(401, 'UNAUTHORIZED', 'Please sign in.');
  const query = new URL(request.url).search;
  return forward(deps, request, `${deps.apiUrl}/api/v1/${path}${query}`, token, false);
}

/** /bff/agent/<path> -> AGENT_URL/v1/<path> (SSE responses are streamed through). */
export async function proxyAgent(
  deps: UpstreamDeps,
  request: Request,
  path: string,
): Promise<Response> {
  if (!sameOrigin(request, deps.appUrl))
    return bffError(403, 'FORBIDDEN', 'Cross-site request refused.');
  if (!isAllowed('agent', request.method, path))
    return bffError(404, 'NOT_FOUND', 'Route not found.');
  const token = readSessionToken(request);
  if (!token) return bffError(401, 'UNAUTHORIZED', 'Please sign in.');
  const query = new URL(request.url).search;
  return forward(deps, request, `${deps.agentUrl}/v1/${path}${query}`, token, true);
}

type AuthKind = 'login' | 'signup' | 'eval';

/**
 * Sign-in routes: forward to the API's auth endpoints, move the returned token
 * into the HttpOnly cookie, and return everything else WITHOUT the token.
 */
export async function authenticate(
  deps: UpstreamDeps,
  request: Request,
  kind: AuthKind,
): Promise<Response> {
  if (!sameOrigin(request, deps.appUrl))
    return bffError(403, 'FORBIDDEN', 'Cross-site request refused.');
  const doFetch = deps.fetch ?? fetch;
  const path = kind === 'eval' ? '/api/eval/token' : `/api/auth/${kind}`;
  let upstream: Response;
  try {
    upstream = await doFetch(`${deps.apiUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: await request.text(),
      cache: 'no-store',
    });
  } catch {
    return bffError(
      502,
      'UPSTREAM_UNAVAILABLE',
      'The service is unavailable. Please try again shortly.',
    );
  }
  const payload = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
  if (!upstream.ok || !payload || typeof payload.token !== 'string') {
    const retry = upstream.headers.get('retry-after');
    return json(
      upstream.ok ? 502 : upstream.status,
      payload ?? { error: { code: 'UPSTREAM_ERROR', message: 'Sign-in failed.' } },
      retry ? { 'retry-after': retry } : {},
    );
  }
  const { token, tokenType: _type, ...rest } = payload;
  const cookie = sessionCookie(token, {
    secure: deps.secureCookies,
    expiresAt: typeof rest.expiresAt === 'string' ? rest.expiresAt : null,
  });
  return json(
    kind === 'signup' ? 201 : 200,
    { authenticated: true, ...rest },
    { 'set-cookie': cookie },
  );
}

/** Revokes the token at the API (best effort) and always clears the cookie. */
export async function logout(deps: UpstreamDeps, request: Request): Promise<Response> {
  if (!sameOrigin(request, deps.appUrl))
    return bffError(403, 'FORBIDDEN', 'Cross-site request refused.');
  const token = readSessionToken(request);
  if (token) {
    await (deps.fetch ?? fetch)(`${deps.apiUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      cache: 'no-store',
    }).catch(() => undefined);
  }
  return new Response(null, {
    status: 204,
    headers: {
      'set-cookie': clearedSessionCookie({ secure: deps.secureCookies }),
      'cache-control': 'no-store',
    },
  });
}
