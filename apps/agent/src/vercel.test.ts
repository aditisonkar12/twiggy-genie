import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settleRunningTurns, trackTurn } from './inflight.js';

/*
 * The agent's Vercel Function handler must keep the invocation alive until the
 * response has closed AND every running turn has finished: a turn completes a
 * started state-changing call (place_order) even after the client disconnects.
 */

const create = vi.fn();
vi.mock('./runtime.js', () => ({ createAgentFromEnv: () => create() }));

let server: http.Server | null = null;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
  create.mockReset();
  vi.resetModules();
});

describe('Vercel handler (agent)', () => {
  it('returns only after the response closed and the running turn finished', async () => {
    let turnDone = false;
    const app = Fastify();
    app.get('/v1/turn', async (_req, reply) => {
      // Like the SSE route: the response ends, the turn's state-changing work continues.
      void trackTurn(
        new Promise<void>((r) =>
          setTimeout(() => {
            turnDone = true;
            r();
          }, 150),
        ),
      );
      return reply.send({ accepted: true });
    });
    create.mockResolvedValue({ app });
    const { default: handler } = await import('./vercel.js');
    const finished: boolean[] = [];
    server = http.createServer((req, res) => {
      void handler(req, res).then(() => finished.push(turnDone));
    });
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await fetch(`${base}/v1/turn`)).status).toBe(200);
    await settleRunningTurns();
    await new Promise((r) => setTimeout(r, 20));
    // The handler resolved only once the turn had completed.
    expect(finished).toEqual([true]);
  });

  it('trackTurn / settleRunningTurns: waits for every running turn, including failed ones', async () => {
    let done = 0;
    void trackTurn(new Promise<void>((r) => setTimeout(() => r(void done++), 30)));
    void trackTurn(
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('x')), 10)),
    ).catch(() => undefined);
    await settleRunningTurns();
    expect(done).toBe(1);
  });
});
