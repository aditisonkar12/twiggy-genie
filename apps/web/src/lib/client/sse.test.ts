import { describe, expect, it } from 'vitest';
import { readSse, SseParser } from './sse';

describe('SseParser', () => {
  it('parses id/event/data blocks, skips comments, handles CRLF and multi-line data', () => {
    const p = new SseParser();
    expect(
      p.push(': genie\r\n\r\nid: 1\r\nevent: text_delta\r\ndata: {"text":"Hi"}\r\n\r\n'),
    ).toEqual([{ id: '1', event: 'text_delta', data: '{"text":"Hi"}' }]);
    expect(p.push('event: x\ndata: a\ndata: b\n\n')).toEqual([
      { id: null, event: 'x', data: 'a\nb' },
    ]);
  });

  it('reassembles events split across arbitrary chunk boundaries, including inside multi-byte characters', () => {
    const text = 'id: 7\nevent: text_delta\ndata: {"text":"₹343 dosa"}\n\n';
    const bytes = new TextEncoder().encode(text);
    const p = new SseParser();
    const out = [];
    for (let i = 0; i < bytes.length; i += 3) out.push(...p.push(bytes.slice(i, i + 3)));
    expect(out).toEqual([{ id: '7', event: 'text_delta', data: '{"text":"₹343 dosa"}' }]);
  });

  it('ignores blocks without data and keeps an incomplete trailing block buffered', () => {
    const p = new SseParser();
    expect(p.push('event: ping\n\nevent: half\ndata: {}')).toEqual([]);
    expect(p.push('\n\n')).toEqual([{ id: null, event: 'half', data: '{}' }]);
  });

  it('readSse yields events from a stream', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('event: a\ndata: 1\n\nevent: b\n'));
        c.enqueue(new TextEncoder().encode('data: 2\n\n'));
        c.close();
      },
    });
    const events = [];
    for await (const e of readSse(body)) events.push(e.event);
    expect(events).toEqual(['a', 'b']);
  });
});
