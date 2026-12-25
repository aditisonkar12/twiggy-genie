import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { issueToken } from '@twiggy/auth';
import { createCommerceConfig } from '@twiggy/commerce';
import { createPrismaClient, type Diet, type PrismaClient } from '@twiggy/database';
import { parseUntrustedDataBlock } from '@twiggy/guardrails';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { describe, inject } from 'vitest';
import { buildMcpApp } from '../app.js';

/** Obviously fake secret for tests only. */
export const TEST_SECRET = 'mcp-test-secret-not-a-real-key-0123456789abcdef';

const databaseUrl = inject('mcpDatabaseUrl');
export const describeDb = databaseUrl ? describe : describe.skip;

export function testPrisma(): PrismaClient {
  if (!databaseUrl) throw new Error('No MCP test database configured');
  return createPrismaClient({ databaseUrl, maxConnections: 8 });
}

export const ist = (hhmm: string, date = '2026-12-25'): Date =>
  new Date(`${date}T${hhmm}:00+05:30`);

export class TestClock {
  constructor(private current: Date) {}
  now = (): Date => new Date(this.current.getTime());
  set(at: Date): void {
    this.current = new Date(at.getTime());
  }
  advanceSeconds(seconds: number): void {
    this.current = new Date(this.current.getTime() + seconds * 1000);
  }
}

export interface RunningServer {
  app: FastifyInstance;
  url: string;
  clock: TestClock;
  close: () => Promise<void>;
}

/** Starts the standalone MCP server on a random local port. */
export async function startServer(
  prisma: PrismaClient,
  options: { at?: Date; logger?: FastifyServerOptions['logger'] } = {},
): Promise<RunningServer> {
  const clock = new TestClock(options.at ?? ist('12:00'));
  const app = buildMcpApp({
    prisma,
    commerce: createCommerceConfig({ authSecret: TEST_SECRET }),
    authSecret: TEST_SECRET,
    now: clock.now,
    logger: options.logger ?? false,
    rateLimitPerMinute: 100_000,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return { app, url: `http://127.0.0.1:${address.port}/mcp`, clock, close: () => app.close() };
}

/** Creates a user directly and issues a token with the shared @twiggy/auth implementation. */
export async function createUserWithToken(
  prisma: PrismaClient,
  options: {
    city?: string;
    diet?: Diet;
    allergens?: string[];
    budgetPaise?: number | null;
    purpose?: 'evaluation' | 'session';
    ttlSeconds?: number;
    now?: Date;
  } = {},
) {
  const purpose = options.purpose ?? 'evaluation';
  const user = await prisma.user.create({
    data: {
      city: options.city ?? 'Bengaluru',
      diet: options.diet ?? 'veg',
      allergens: options.allergens ?? ['peanut'],
      defaultBudgetPaise: options.budgetPaise ?? null,
      isEvaluationUser: purpose === 'evaluation',
      ...(purpose === 'session'
        ? {
            email: `mcp.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}@example.com`,
            passwordHash: 'not-used-in-mcp-tests',
          }
        : {}),
    },
  });
  await prisma.cart.create({ data: { userId: user.id } });
  const { token } = await issueToken(prisma, {
    userId: user.id,
    purpose,
    authSecret: TEST_SECRET,
    ttlSeconds: options.ttlSeconds ?? 3600,
    now: options.now ?? ist('12:00'),
  });
  return { userId: user.id, token };
}

/** Connects the official SDK client over Streamable HTTP with a bearer token. */
export async function connect(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'twiggy-tests', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  // Like real clients (Claude, Inspector, Cursor): list tools first, which makes the
  // SDK client validate every later result against the advertised output schemas.
  await client.listTools();
  return client;
}

export interface ToolCall {
  isError: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: test helper over arbitrary structured content; every use is asserted.
  data: any;
  text: string;
}

export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCall> {
  const result = await client.callTool({ name, arguments: args });
  const content = (result.content ?? []) as { type: string; text?: string }[];
  const text = content.map((c) => c.text ?? '').join('\n');
  const isError = result.isError === true;
  // Errors carry their structured payload inside the text's untrusted-data block.
  const block = text.indexOf('<untrusted-data');
  const data =
    isError && block >= 0
      ? parseUntrustedDataBlock(text.slice(block)).data
      : (result.structuredContent ?? null);
  return { isError, data, text };
}

/** A raw JSON-RPC POST, for protocol-level tests. */
export async function rawPost(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; text: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

export const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw-test', version: '1.0.0' },
  },
};
