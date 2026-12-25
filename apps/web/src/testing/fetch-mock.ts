import { vi } from 'vitest';

/*
 * A small fetch() stand-in for ISOLATED component tests only (the end-to-end
 * suite in apps/web/e2e uses the real services). Routes are matched by method
 * and path; every call is recorded so tests can assert what was (not) sent.
 */

export interface Call {
  method: string;
  url: string;
  body: unknown;
}

type Handler = (call: Call) => Response | Promise<Response>;

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** An SSE response whose events are delivered in separate chunks (optionally never finishing). */
export function sseResponse(
  events: { event: string; data: unknown }[],
  options: { cut?: boolean } = {},
): Response {
  const encoder = new TextEncoder();
  const chunks = [
    ': genie\n\n',
    ...events.map((e, i) => `id: ${i + 1}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`),
  ];
  let next = 0;
  // One chunk per read; a cut stream fails only after its chunks were delivered (like a dropped connection).
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[next];
      next += 1;
      if (chunk !== undefined) controller.enqueue(encoder.encode(chunk));
      else if (options.cut) controller.error(new TypeError('network error'));
      else controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

export function mockFetch(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call = { method, url, body };
    calls.push(call);
    const path = url.split('?')[0] ?? url;
    const handler = routes[`${method} ${url}`] ?? routes[`${method} ${path}`];
    if (!handler)
      return jsonResponse(404, {
        error: { code: 'NOT_FOUND', message: `No mock for ${method} ${url}` },
      });
    return handler(call);
  });
  vi.stubGlobal('fetch', fn);
  return {
    calls,
    fn,
    sent: (method: string, path: string) =>
      calls.filter((c) => c.method === method && c.url.split('?')[0] === path),
  };
}
