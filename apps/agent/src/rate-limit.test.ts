import net from 'node:net';
import { Writable } from 'node:stream';
import type { PrismaClient } from '@twiggy/database';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createMockProvider } from './llm/mock.js';

/*
 * Regression: a client disconnecting while the (asynchronous) token lookup
 * runs left request.ip undefined when the rate-limit hook ran, and the
 * plugin's default key generator threw "reading 'toLowerCase'" (an unhandled
 * error). A stub answers the token lookup after 30 ms and lists no conversations.
 */

const ORIGIN = 'http://localhost:3000';
const TOKEN = `tgt_${'q'.repeat(43)}`;
const slowAuthPrisma = {
  accessToken: {
    findUnique: async ({ where }: { where: { tokenHash: string } }) => {
      await new Promise((r) => setTimeout(r, 30));
      return {
        id: 't1',
        userId: '00000000-0000-4000-8000-000000000002',
        purpose: 'session',
        tokenHash: where.tokenHash,
        expiresAt: new Date(Date.now() + 3_600_000),
        revokedAt: null,
      };
    },
  },
  conversation: { findMany: async () => [] },
} as unknown as PrismaClient;

let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

function build(rateLimitPerMinute: number) {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      lines.push(String(chunk));
      done();
    },
  });
  app = buildApp({
    prisma: slowAuthPrisma,
    authSecret: 'agent-rate-limit-test-secret-not-real-0123',
    provider: createMockProvider(() => ({ text: 'unused' })),
    mcpUrl: 'http://127.0.0.1:9/mcp',
    corsOrigins: [ORIGIN],
    rateLimitPerMinute,
    logger: { level: 'error', stream },
  });
  return { app, lines };
}

describe('agent rate limiting', () => {
  it('clients disconnecting during the authentication lookup do not raise errors', async () => {
    const { app: a, lines } = build(10_000);
    await a.listen({ host: '127.0.0.1', port: 0 });
    const port = (a.server.address() as net.AddressInfo).port;
    for (let i = 0; i < 30; i++) {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          `GET /v1/conversations HTTP/1.1\r\nHost: localhost\r\nOrigin: ${ORIGIN}\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`,
        );
        setTimeout(() => socket.destroy(), 5);
      });
      socket.on('error', () => {});
    }
    await new Promise((r) => setTimeout(r, 800));
    expect(lines.filter((l) => /"level":(50|60)/.test(l))).toEqual([]);
    const ok = await fetch(`http://127.0.0.1:${port}/v1/conversations`, {
      headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  it('normal requests are still limited per client', async () => {
    const { app: a } = build(3);
    const get = (remoteAddress?: string) =>
      a.inject({
        method: 'GET',
        url: '/v1/conversations',
        headers: { authorization: `Bearer ${TOKEN}` },
        ...(remoteAddress ? { remoteAddress } : {}),
      });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await get()).statusCode);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect((await get()).json().error.code).toBe('RATE_LIMITED');
    expect((await get('10.9.9.7')).statusCode).toBe(200);
  });

  it('with TRUST_PROXY off (the default) a spoofed X-Forwarded-For does not buy a new budget', async () => {
    const { app: a } = build(2);
    const headers = { authorization: `Bearer ${TOKEN}` };
    for (let i = 0; i < 2; i++)
      await a.inject({ method: 'GET', url: '/v1/conversations', headers });
    const spoofed = await a.inject({
      method: 'GET',
      url: '/v1/conversations',
      headers: { ...headers, 'x-forwarded-for': '203.0.113.99' },
    });
    expect(spoofed.statusCode).toBe(429);
  });
});
