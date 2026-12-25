import { issueToken } from '@twiggy/auth';
import { createCommerceConfig, createCommerceService } from '@twiggy/commerce';
import { createPrismaClient, type Diet, type PrismaClient } from '@twiggy/database';
import { buildMcpApp } from '@twiggy/mcp-server';
import type { FastifyInstance } from 'fastify';
import { describe, inject } from 'vitest';
import type { AgentConfig } from '../agent.js';
import { buildApp } from '../app.js';
import type { LlmProvider } from '../llm/types.js';
import { connectMcp, type McpToolClient } from '../mcp/client.js';

/** Obviously fake secret for tests only. */
export const TEST_SECRET = 'agent-test-secret-not-a-real-key-0123456789abcdef';
export const TEST_ORIGIN = 'http://localhost:3000';

const databaseUrl = inject('agentDatabaseUrl');
export const describeDb = databaseUrl ? describe : describe.skip;

export function testPrisma(): PrismaClient {
  if (!databaseUrl) throw new Error('No agent test database configured');
  return createPrismaClient({ databaseUrl, maxConnections: 8 });
}

export const ist = (hhmm: string, date = '2026-12-25'): Date =>
  new Date(`${date}T${hhmm}:00+05:30`);

export class TestClock {
  constructor(private current: Date) {}
  now = (): Date => new Date(this.current.getTime());
  advanceSeconds(seconds: number): void {
    this.current = new Date(this.current.getTime() + seconds * 1000);
  }
}

export interface ToolLogEntry {
  /** Which token the MCP client was opened with (identifies the user). */
  token: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  code?: string;
}

export interface Stack {
  agentUrl: string;
  mcpUrl: string;
  clock: TestClock;
  /** Every MCP tool call the agent actually made (after the policy gate). */
  toolLog: ToolLogEntry[];
  /** Tokens used to open MCP connections, in order. */
  mcpConnections: string[];
  /** Number of MCP clients currently open. */
  openClients: () => number;
  /** The commerce service, standing in for the web app's REST approval call. */
  commerce: ReturnType<typeof createCommerceService>;
  agent: FastifyInstance;
  mcp: FastifyInstance;
  close: () => Promise<void>;
}

/** Starts the real MCP server and the agent (with the given provider) on random local ports. */
export async function startStack(
  prisma: PrismaClient,
  provider: LlmProvider,
  options: { agent?: Partial<AgentConfig>; at?: Date; mcpTimeoutMs?: number } = {},
): Promise<Stack> {
  const clock = new TestClock(options.at ?? ist('12:00'));
  const commerceConfig = createCommerceConfig({ authSecret: TEST_SECRET });
  const mcp = buildMcpApp({
    prisma,
    commerce: commerceConfig,
    authSecret: TEST_SECRET,
    now: clock.now,
    rateLimitPerMinute: 100_000,
  });
  await mcp.listen({ host: '127.0.0.1', port: 0 });
  const mcpAddress = mcp.server.address();
  if (!mcpAddress || typeof mcpAddress === 'string') throw new Error('no port');
  const mcpUrl = `http://127.0.0.1:${mcpAddress.port}/mcp`;

  const toolLog: ToolLogEntry[] = [];
  const mcpConnections: string[] = [];
  let open = 0;
  const recordingConnect = async (token: string): Promise<McpToolClient> => {
    mcpConnections.push(token);
    const client = await connectMcp({
      url: mcpUrl,
      token,
      timeoutMs: options.mcpTimeoutMs ?? 10_000,
    });
    open += 1;
    return {
      ...client,
      async call(name, args, signal) {
        const outcome = await client.call(name, args, signal);
        toolLog.push({
          token,
          name,
          args,
          ok: outcome.ok,
          ...(outcome.error ? { code: outcome.error.code } : {}),
        });
        return outcome;
      },
      async close() {
        open -= 1;
        await client.close();
      },
    };
  };

  const agent = buildApp({
    prisma,
    authSecret: TEST_SECRET,
    provider,
    mcpUrl,
    agent: options.agent ?? {},
    corsOrigins: [TEST_ORIGIN],
    rateLimitPerMinute: 100_000,
    now: clock.now,
    connectMcp: recordingConnect,
  });
  await agent.listen({ host: '127.0.0.1', port: 0 });
  const agentAddress = agent.server.address();
  if (!agentAddress || typeof agentAddress === 'string') throw new Error('no port');

  return {
    agentUrl: `http://127.0.0.1:${agentAddress.port}`,
    mcpUrl,
    clock,
    toolLog,
    mcpConnections,
    openClients: () => open,
    commerce: createCommerceService({ prisma, config: commerceConfig, now: clock.now }),
    agent,
    mcp,
    close: async () => {
      await agent.close();
      await mcp.close();
    },
  };
}

export async function createUserWithToken(
  prisma: PrismaClient,
  options: {
    city?: string;
    diet?: Diet;
    allergens?: string[];
    budgetPaise?: number | null;
    purpose?: 'evaluation' | 'session';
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
            email: `agent.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}@example.com`,
            passwordHash: 'not-used-in-agent-tests',
          }
        : {}),
    },
  });
  await prisma.cart.create({ data: { userId: user.id } });
  const { token } = await issueToken(prisma, {
    userId: user.id,
    purpose,
    authSecret: TEST_SECRET,
    ttlSeconds: 3600,
    now: options.now ?? ist('12:00'),
  });
  return { userId: user.id, token };
}

export interface SseEvent {
  id: number;
  event: string;
  // biome-ignore lint/suspicious/noExplicitAny: test helper over arbitrary event payloads; every use is asserted.
  data: any;
}

export function parseSse(body: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of body.split('\n\n')) {
    const lines = block.split('\n').filter((l) => l && !l.startsWith(':'));
    if (lines.length === 0) continue;
    const field = (name: string) =>
      lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
    events.push({
      id: Number(field('id')),
      event: field('event') ?? '',
      data: JSON.parse(field('data') ?? 'null'),
    });
  }
  return events;
}

export interface ChatResult {
  status: number;
  headers: Headers;
  events: SseEvent[];
  /** Concatenated text_delta. */
  text: string;
  /** JSON body for non-stream responses. */
  // biome-ignore lint/suspicious/noExplicitAny: error envelope, asserted by callers.
  json: any;
  types: string[];
}

let messageCounter = 0;
export const newMessageId = () =>
  `msg_${Date.now().toString(36)}_${(messageCounter++).toString(36)}`;

export async function api(
  stack: Stack,
  method: 'GET' | 'POST',
  path: string,
  token: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${stack.agentUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  // biome-ignore lint/suspicious/noExplicitAny: response JSON, asserted by callers.
  return { status: response.status, headers: response.headers, text, json: json as any };
}

export async function newConversation(stack: Stack, token: string): Promise<string> {
  const r = await api(stack, 'POST', '/v1/conversations', token);
  if (r.status !== 201) throw new Error(`create conversation failed: ${r.status}`);
  return r.json.conversationId as string;
}

export async function chat(
  stack: Stack,
  token: string,
  conversationId: string,
  message: string,
  options: { clientMessageId?: string; approval?: { confirmationId: string } } = {},
): Promise<ChatResult> {
  const r = await api(stack, 'POST', `/v1/conversations/${conversationId}/messages`, token, {
    message,
    clientMessageId: options.clientMessageId ?? newMessageId(),
    ...(options.approval ? { approval: options.approval } : {}),
  });
  const isStream = r.headers.get('content-type')?.startsWith('text/event-stream') ?? false;
  const events = isStream ? parseSse(r.text) : [];
  return {
    status: r.status,
    headers: r.headers,
    events,
    types: events.map((e) => e.event),
    text: events
      .filter((e) => e.event === 'text_delta')
      .map((e) => e.data.text as string)
      .join(''),
    json: isStream ? null : r.json,
  };
}

export function eventsOf(result: ChatResult, type: string): SseEvent[] {
  return result.events.filter((e) => e.event === type);
}
