import { createCommerceConfig } from '@twiggy/commerce';
import type { PrismaClient } from '@twiggy/database';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';

// No database is needed for these: they never reach a route that queries it.
describe('api service basics', () => {
  const app = buildApp({
    prisma: {} as PrismaClient,
    commerce: createCommerceConfig({ authSecret: 'x'.repeat(40) }),
    authSecret: 'x'.repeat(40),
    sessionTtlSeconds: 60,
    evalTokenTtlSeconds: 60,
    corsOrigins: [],
  });
  afterAll(() => app.close());

  it('keeps the /health route', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', service: 'api' });
  });

  it('returns the structured error envelope for unknown routes', async () => {
    const response = await app.inject({ method: 'GET', url: '/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'No such endpoint.',
        requestId: expect.stringMatching(/^req_/),
      },
    });
  });

  it('rejects protected routes without a token before touching the database', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/cart' });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.json().error.code).toBe('UNAUTHORIZED');
  });

  it('sets security headers and ignores client-supplied request IDs', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'request-id': 'evil' },
    });
    expect(response.headers).toMatchObject({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    });
    expect(response.headers['x-request-id']).toMatch(/^req_/);
  });
});
