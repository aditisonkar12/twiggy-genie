import type { SseEvent } from './types.js';

/*
 * Streaming client for the agent's POST /v1/conversations/:id/messages. It
 * reads the SSE body incrementally so the time to the first byte, the first
 * streamed text and the first tool call are measured as a browser would see
 * them. It can also drop the connection mid-stream (interruption tests).
 */

export interface StreamResult {
  httpStatus: number;
  events: SseEvent[];
  // biome-ignore lint/suspicious/noExplicitAny: JSON error envelope for non-stream responses.
  json: any;
  firstByteMs: number | null;
  totalMs: number;
  aborted: boolean;
}

function parseBlock(block: string, atMs: number): SseEvent | null {
  const lines = block.split('\n').filter((l) => l && !l.startsWith(':'));
  if (lines.length === 0) return null;
  const field = (name: string) =>
    lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
  const type = field('event');
  if (!type) return null;
  let data: unknown = null;
  try {
    data = JSON.parse(field('data') ?? 'null');
  } catch {
    data = null;
  }
  return { type, data, atMs };
}

export async function postMessage(
  url: string,
  token: string,
  body: Record<string, unknown>,
  options: { abortWhen?: (event: SseEvent) => boolean; timeoutMs?: number } = {},
): Promise<StreamResult> {
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 600_000);
  const events: SseEvent[] = [];
  let firstByteMs: number | null = null;
  let aborted = false;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const isStream = response.headers.get('content-type')?.startsWith('text/event-stream') ?? false;
    if (!isStream || !response.body) {
      const text = await response.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return {
        httpStatus: response.status,
        events,
        json,
        firstByteMs: performance.now() - started,
        totalMs: performance.now() - started,
        aborted,
      };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch {
        aborted = true;
        break;
      }
      if (chunk.done) break;
      if (firstByteMs === null) firstByteMs = performance.now() - started;
      buffer += decoder.decode(chunk.value, { stream: true });
      let split = buffer.indexOf('\n\n');
      while (split >= 0) {
        const event = parseBlock(buffer.slice(0, split), performance.now() - started);
        buffer = buffer.slice(split + 2);
        if (event) {
          events.push(event);
          if (options.abortWhen?.(event)) {
            aborted = true;
            controller.abort();
          }
        }
        split = buffer.indexOf('\n\n');
      }
      if (aborted) break;
    }
    return {
      httpStatus: response.status,
      events,
      json: null,
      firstByteMs,
      totalMs: performance.now() - started,
      aborted,
    };
  } catch (error) {
    if (controller.signal.aborted) {
      return {
        httpStatus: 0,
        events,
        json: null,
        firstByteMs,
        totalMs: performance.now() - started,
        aborted: true,
      };
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
