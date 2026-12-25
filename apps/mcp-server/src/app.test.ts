import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';

describe('mcp-server service', () => {
  const app = buildApp();
  afterAll(() => app.close());

  it('responds to the health check', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', service: 'mcp-server' });
  });

  it('does not expose unimplemented routes', async () => {
    const response = await app.inject({ method: 'GET', url: '/nope' });
    expect(response.statusCode).toBe(404);
  });
});
