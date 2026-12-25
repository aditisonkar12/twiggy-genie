import net from 'node:net';
import { Writable } from 'node:stream';
import { createCommerceConfig } from '@twiggy/commerce';
import type { PrismaClient } from '@twiggy/database';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { DISCONNECTED_CLIENT_KEY, rateLimitKey } from './rate-limit-key.js';

/*
 * Regression: a client that disconnects while the CORS origin check runs left
 * request.ip undefined, and @fastify/rate-limit's default key generator threw
 * "Cannot read properties of undefined (reading 'toLowerCase')", logged as an
 * unhandled error. Observed in the e2e runs on authenticated routes, where the
 * asynchronous authentication hook runs before the route-level rate-limit hook.
 * No database: a stub answers the two lookups (see slowAuthPrisma).
 */

const ORIGIN = 'http://localhost:3000';
const TOKEN = `tgt_${'r'.repeat(43)}`;

/**
 * Minimal stand-in for the two lookups GET /api/v1/users/me makes. The token
 * lookup takes 30 ms, like a database round trip: during that time the
 * authentication hook is pending, and a client can disconnect before the
 * rate-limit hook (which runs after it) reads request.ip.
 */
const slowAuthPrisma = {
  accessToken: {
    findUnique: async ({ where }: { where: { tokenHash: string } }) => {
      await new Promise((r) => setTimeout(r, 30));
      return {
        id: 't1',
        userId: '00000000-0000-4000-8000-000000000001',
        purpose: 'session',
        tokenHash: where.tokenHash,
        expiresAt: new Date(Date.now() + 3_600_000),
        revokedAt: null,
      };
    },
  },
  user: {
    findUnique: async () => ({
      id: '00000000-0000-4000-8000-000000000001',
      email: 'rate@example.com',
      name: null,
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
      defaultBudgetPaise: null,
      isEvaluationUser: false,
      createdAt: new Date('2026-12-25T00:00:00Z'),
    }),
  },
} as unknown as PrismaClient;
let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

function build(rateLimits: {
  globalPerMinute: number;
  evalTokenPerMinute?: number;
  authPerMinute?: number;
}) {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      lines.push(String(chunk));
      done();
    },
  });
  app = buildApp({
    prisma: slowAuthPrisma,
    commerce: createCommerceConfig({ authSecret: 'rate-limit-test-secret-not-real-0123456789' }),
    authSecret: 'rate-limit-test-secret-not-real-0123456789',
    sessionTtlSeconds: 3600,
    evalTokenTtlSeconds: 3600,
    corsOrigins: [ORIGIN],
    rateLimits: { authPerMinute: 100, evalTokenPerMinute: 100, ...rateLimits },
    logger: { level: 'error', stream },
  });
  return { app, lines };
}

describe('rate limiting', () => {
  it('clients disconnecting during the authentication lookup do not raise errors', async () => {
    const { app: a, lines } = build({ globalPerMinute: 10_000 });
    await a.listen({ host: '127.0.0.1', port: 0 });
    const port = (a.server.address() as net.AddressInfo).port;
    for (let i = 0; i < 30; i++) {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          `GET /api/v1/users/me HTTP/1.1\r\nHost: localhost\r\nOrigin: ${ORIGIN}\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`,
        );
        // Disconnect while the (30 ms) token lookup is still pending.
        setTimeout(() => socket.destroy(), 5);
      });
      socket.on('error', () => {});
    }
    await new Promise((r) => setTimeout(r, 800));
    expect(lines.filter((l) => /"level":(50|60)/.test(l))).toEqual([]);
    expect(lines.join('')).not.toContain('toLowerCase');
    // The server still answers normally afterwards, with CORS.
    const ok = await fetch(`http://127.0.0.1:${port}/api/v1/users/me`, {
      headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  it('authenticated requests are still limited per client (global limit)', async () => {
    const { app: a } = build({ globalPerMinute: 3 });
    const get = (remoteAddress?: string) =>
      a.inject({
        method: 'GET',
        url: '/api/v1/users/me',
        headers: { authorization: `Bearer ${TOKEN}` },
        ...(remoteAddress ? { remoteAddress } : {}),
      });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await get()).statusCode);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect((await get('10.9.9.8')).statusCode).toBe(200);
  });

  it('normal requests are still limited per client, on route limits', async () => {
    // Public routes with their own limits; no token and an invalid body need no database.
    const { app: a } = build({ globalPerMinute: 1000, authPerMinute: 3 });
    const statuses = [];
    for (let i = 0; i < 4; i++)
      statuses.push((await a.inject({ method: 'POST', url: '/api/auth/logout' })).statusCode);
    expect(statuses).toEqual([204, 204, 204, 429]);
    const limited = await a.inject({ method: 'POST', url: '/api/auth/logout' });
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
    // Another client address has its own budget.
    expect(
      (await a.inject({ method: 'POST', url: '/api/auth/logout', remoteAddress: '10.9.9.9' }))
        .statusCode,
    ).toBe(204);

    const { app: b } = build({ globalPerMinute: 1000, evalTokenPerMinute: 2 });
    const evalStatuses = [];
    for (let i = 0; i < 3; i++) {
      evalStatuses.push(
        (await b.inject({ method: 'POST', url: '/api/eval/token', payload: { diet: 'x' } }))
          .statusCode,
      );
    }
    expect(evalStatuses).toEqual([400, 400, 429]);
  });

  it('keys: one per IPv4 address, IPv6 grouped by /64 (as the plugin default), a fallback only without an address', () => {
    const req = (ip: string | undefined, remote?: string) =>
      ({ ip, raw: { socket: { remoteAddress: remote } } }) as unknown as FastifyRequest;
    expect(rateLimitKey(req('10.0.0.1'))).toBe('10.0.0.1');
    expect(rateLimitKey(req('2001:db8:abcd:12:1:2:3:4'))).toBe(
      rateLimitKey(req('2001:db8:abcd:12:ffff::1')),
    );
    expect(rateLimitKey(req('2001:db8:abcd:12:1:2:3:4'))).not.toBe(
      rateLimitKey(req('2001:db8:abcd:13::1')),
    );
    expect(rateLimitKey(req(undefined, '10.0.0.2'))).toBe('10.0.0.2');
    expect(rateLimitKey(req(undefined))).toBe(DISCONNECTED_CLIENT_KEY);
  });

  it('with TRUST_PROXY off (the default) a spoofed X-Forwarded-For does not buy a new budget', async () => {
    const { app: a } = build({ globalPerMinute: 2 });
    const headers = { authorization: `Bearer ${TOKEN}` };
    for (let i = 0; i < 2; i++) await a.inject({ method: 'GET', url: '/api/v1/users/me', headers });
    const spoofed = await a.inject({
      method: 'GET',
      url: '/api/v1/users/me',
      headers: { ...headers, 'x-forwarded-for': '203.0.113.99' },
    });
    expect(spoofed.statusCode).toBe(429);
  });
});
