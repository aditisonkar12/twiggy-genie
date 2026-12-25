import type { PrismaClient } from '@twiggy/database';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createMockProvider } from './llm/mock.js';

describe('agent service', () => {
  // No database access happens on these paths: a missing or malformed token is rejected before any lookup.
  const app = buildApp({
    prisma: {} as PrismaClient,
    authSecret: 'unit-test-secret-not-real-0123456789abcdef',
    provider: createMockProvider(() => ({ text: 'unused' })),
    mcpUrl: 'http://127.0.0.1:9/mcp',
  });
  afterAll(() => app.close());

  it('responds to the health check', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', service: 'agent' });
  });

  it('does not expose unimplemented routes', async () => {
    const response = await app.inject({ method: 'GET', url: '/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('NOT_FOUND');
  });

  it('requires a bearer token on every conversation route (no DB lookup for a malformed token)', async () => {
    for (const [method, url] of [
      ['POST', '/v1/conversations'],
      ['GET', '/v1/conversations'],
      ['GET', '/v1/conversations/00000000-0000-0000-0000-000000000000'],
      ['POST', '/v1/conversations/00000000-0000-0000-0000-000000000000/messages'],
    ] as const) {
      for (const authorization of [undefined, 'Bearer nope', 'Basic abc', 'tgt_x']) {
        const response = await app.inject({
          method,
          url,
          headers: authorization ? { authorization } : {},
        });
        expect(response.statusCode).toBe(401);
        expect(response.headers['www-authenticate']).toBe('Bearer');
        expect(response.json().error.code).toBe('UNAUTHORIZED');
      }
    }
  });

  it('sets security headers and never caches', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-request-id']).toMatch(/^req_/);
  });
});
