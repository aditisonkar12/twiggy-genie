import { createCommerceConfig } from '@twiggy/commerce';
import type { PrismaClient } from '@twiggy/database';
import { afterAll, describe, expect, it } from 'vitest';
import { buildMcpApp } from './app.js';

// No database is needed: these requests never reach a query.
describe('standalone MCP server basics', () => {
  const app = buildMcpApp({
    prisma: {} as PrismaClient,
    commerce: createCommerceConfig({ authSecret: 'x'.repeat(40) }),
    authSecret: 'x'.repeat(40),
  });
  afterAll(() => app.close());

  it('responds to the health check', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', service: 'mcp-server' });
  });

  it('rejects an unauthenticated MCP request before touching the database', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
  });

  it('does not expose unimplemented routes', async () => {
    expect((await app.inject({ method: 'GET', url: '/nope' })).statusCode).toBe(404);
  });
});
