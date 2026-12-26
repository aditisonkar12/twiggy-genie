import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { EnvValidationError } from '@twiggy/config';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

/*
 * The Vercel Function handler (vercel.ts): hands requests to the Fastify app
 * built by runtime.ts, answers a generic 500 when configuration is invalid
 * (variable names go to the log, never values), and retries the build.
 */

const create = vi.fn();
vi.mock('./runtime.js', () => ({ createApiFromEnv: () => create() }));

let server: http.Server | null = null;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
  create.mockReset();
  vi.resetModules();
});

async function serve(): Promise<string> {
  const { default: handler } = await import('./vercel.js');
  server = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('Vercel handler (API)', () => {
  it('routes every request through the Fastify app, built once', async () => {
    const app = Fastify();
    app.get('/health', async () => ({ status: 'ok' }));
    app.get('/api/v1/x', async (req) => ({ url: req.url }));
    create.mockReturnValue({ app });
    const base = await serve();
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(await (await fetch(`${base}/api/v1/x?q=1`)).json()).toEqual({ url: '/api/v1/x?q=1' });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('invalid configuration: generic 500, variable names logged (never values), retried next time', async () => {
    const logged: string[] = [];
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((m: unknown) => void logged.push(String(m)));
    create.mockImplementationOnce(() => {
      throw new EnvValidationError('api', ['AUTH_SECRET: is required']);
    });
    const base = await serve();
    const failed = await fetch(`${base}/health`);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({
      error: { code: 'SERVICE_UNAVAILABLE', message: 'The service is not available.' },
    });
    const app = Fastify();
    app.get('/health', async () => ({ status: 'ok' }));
    create.mockReturnValue({ app });
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(logged.join('\n')).toContain('AUTH_SECRET');
    spy.mockRestore();
  });
});
