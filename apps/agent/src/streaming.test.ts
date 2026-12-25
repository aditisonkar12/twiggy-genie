import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { parseStored } from './conversation/messages.js';
import { createMockProvider, type MockProvider } from './llm/mock.js';
import { LlmError, type LlmProvider } from './llm/types.js';
import {
  api,
  chat,
  createUserWithToken,
  describeDb,
  eventsOf,
  newConversation,
  newMessageId,
  parseSse,
  type Stack,
  startStack,
  TEST_ORIGIN,
  TEST_SECRET,
  testPrisma,
} from './testing/fixtures.js';
import { call, genieBrain } from './testing/genie-script.js';

describeDb('SSE streaming, cancellation, retries and failures', () => {
  let prisma: PrismaClient;
  let provider: MockProvider;
  let stack: Stack;

  beforeAll(async () => {
    prisma = testPrisma();
    provider = createMockProvider(genieBrain);
    stack = await startStack(prisma, provider, { agent: { maxToolSteps: 3 } });
  });
  afterAll(async () => {
    await stack.close();
    await prisma.$disconnect();
  });
  beforeEach(() => provider.setScript(genieBrain));

  async function session() {
    const u = await createUserWithToken(prisma);
    const conversationId = await newConversation(stack, u.token);
    const rows = async () =>
      (
        await prisma.conversationMessage.findMany({
          where: { conversationId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      ).map((r) => parseStored(r));
    return {
      ...u,
      conversationId,
      rows,
      say: (text: string, extra: Parameters<typeof chat>[4] = {}) =>
        chat(stack, u.token, conversationId, text, extra),
    };
  }

  /** Opens a stream and returns events as they arrive, with a handle to disconnect. */
  async function openStream(token: string, conversationId: string, message: string) {
    const controller = new AbortController();
    const response = await fetch(`${stack.agentUrl}/v1/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message, clientMessageId: newMessageId() }),
      signal: controller.signal,
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error('no body');
    let buffer = '';
    const waitFor = async (type: string) => {
      while (!parseSse(buffer).some((e) => e.event === type)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before ${type}`);
        buffer += new TextDecoder().decode(value);
      }
    };
    return { waitFor, disconnect: () => controller.abort() };
  }

  async function until(check: () => Promise<boolean>, timeoutMs = 20_000) {
    const start = Date.now();
    while (!(await check())) {
      if (Date.now() - start > timeoutMs) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it('emits ordered, well-formed events with SSE headers and no secrets', async () => {
    const s = await session();
    const r = await s.say('add 2 D0001');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(r.headers.get('cache-control')).toMatch(/no-store/);
    expect(r.headers.get('x-request-id')).toMatch(/^req_/);
    expect(r.types).toEqual([
      'message_start',
      'tool_call_start',
      'tool_call_result',
      ...r.types.slice(3, -1).map(() => 'text_delta'),
      'message_end',
    ]);
    expect(r.events.map((e) => e.id)).toEqual(r.events.map((_, i) => i + 1));
    expect(r.events[0]?.data).toMatchObject({ conversationId: s.conversationId, replayed: false });
    expect(r.events.at(-1)?.data).toEqual({
      turnId: r.events[0]?.data.turnId,
      status: 'completed',
    });
    const start = eventsOf(r, 'tool_call_start')[0]?.data;
    expect(eventsOf(r, 'tool_call_result')[0]?.data.toolCallId).toBe(start.toolCallId);
    expect(r.text).toBe('Your cart has 2 items, total ₹686.00.');
    const raw = JSON.stringify(r.events);
    for (const secret of [
      s.token,
      s.userId,
      TEST_SECRET,
      'tokenHash',
      'secretHash',
      'untrusted-data',
    ])
      expect(raw).not.toContain(secret);
  });

  it('passes CORS for the configured origin only, also on the event stream', async () => {
    const s = await session();
    const ok = await api(
      stack,
      'POST',
      `/v1/conversations/${s.conversationId}/messages`,
      s.token,
      { message: 'hi', clientMessageId: newMessageId() },
      { origin: TEST_ORIGIN },
    );
    expect(ok.headers.get('access-control-allow-origin')).toBe(TEST_ORIGIN);
    const evil = await api(stack, 'GET', '/v1/conversations', s.token, undefined, {
      origin: 'https://evil.example',
    });
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('a retried message (same clientMessageId) replays the stored reply without re-running the model or any tool', async () => {
    const s = await session();
    await s.say('add D0001');
    await s.say('checkout');
    const clientMessageId = newMessageId();
    const first = await s.say('yes', { clientMessageId });
    const orderId = eventsOf(first, 'order_completed')[0]?.data.orderId;
    expect(orderId).toBeTruthy();
    const requests = provider.requests.length;
    const tools = stack.toolLog.length;

    const again = await s.say('yes', { clientMessageId });
    expect(again.types).toEqual(['message_start', 'text_delta', 'order_completed', 'message_end']);
    expect(again.events[0]?.data).toMatchObject({
      replayed: true,
      turnId: first.events[0]?.data.turnId,
    });
    expect(again.text).toBe(first.text);
    expect(eventsOf(again, 'order_completed')[0]?.data.orderId).toBe(orderId);
    expect(again.events.at(-1)?.data.status).toBe('replayed');
    expect(provider.requests.length).toBe(requests);
    expect(stack.toolLog.length).toBe(tools);
    expect(await prisma.order.count({ where: { userId: s.userId } })).toBe(1);
    expect(
      (await s.rows()).filter(
        (m) => m?.role === 'user' && m.content.clientMessageId === clientMessageId,
      ),
    ).toHaveLength(1);
  });

  it('a client disconnect cancels the model step, persists the cancellation and frees the conversation', async () => {
    const s = await session();
    provider.setScript(() => ({ delayMs: 5_000, next: { text: 'too late' } }));
    const stream = await openStream(s.token, s.conversationId, 'hello');
    await stream.waitFor('message_start');
    stream.disconnect();
    await until(async () =>
      (await s.rows()).some((m) => m?.role === 'assistant' && m.content.status === 'cancelled'),
    );
    expect(
      (await s.rows()).some((m) => m?.role === 'assistant' && m.content.text === 'too late'),
    ).toBe(false);
    await until(async () => stack.openClients() === 0);
    provider.setScript(genieBrain);
    expect((await s.say('hello again')).status).toBe(200);
  });

  it('a disconnect after a cart change keeps the executed tool call and its result (never re-run)', async () => {
    const s = await session();
    provider.setScript((ctx) =>
      ctx.turnToolResults.length === 0
        ? call('add_to_cart', { dish_id: 'D0001' })
        : { delayMs: 5_000, next: { text: 'done' } },
    );
    const stream = await openStream(s.token, s.conversationId, 'add D0001');
    await stream.waitFor('tool_call_result');
    stream.disconnect();
    await until(async () =>
      (await s.rows()).some((m) => m?.role === 'assistant' && m.content.status === 'cancelled'),
    );
    const rows = await s.rows();
    expect(rows.map((m) => m?.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(rows[2]?.role === 'tool' && rows[2].content.results[0]).toMatchObject({
      name: 'add_to_cart',
      ok: true,
    });
    const cart = await prisma.cart.findUniqueOrThrow({
      where: { userId: s.userId },
      include: { items: true },
    });
    expect(cart.items.map((i) => [i.dishId, i.quantity])).toEqual([['D0001', 1]]);
  });

  it('one reply at a time per conversation (409 while a reply is streaming)', async () => {
    const s = await session();
    provider.setScript(() => ({ delayMs: 1_500, next: { text: 'slow reply' } }));
    const slow = s.say('first');
    await until(
      async () =>
        (await api(stack, 'GET', `/v1/conversations/${s.conversationId}`, s.token)).json
          .inProgress === true,
    );
    const busy = await s.say('second');
    expect(busy.status).toBe(409);
    expect(busy.json.error.code).toBe('CONVERSATION_BUSY');
    expect((await slow).text).toBe('slow reply');
  });

  it('model failures end the turn with an error event and a persisted failed status', async () => {
    const s = await session();
    for (const code of [
      'LLM_RATE_LIMITED',
      'LLM_TIMEOUT',
      'LLM_UNAVAILABLE',
      'LLM_AUTH',
    ] as const) {
      provider.setScript(() => ({
        error: new LlmError(code, 'internal detail that must not leak'),
      }));
      const r = await s.say(`try ${code}`);
      expect(r.types).toEqual(['message_start', 'error', 'message_end']);
      expect(eventsOf(r, 'error')[0]?.data.code).toBe(code);
      expect(JSON.stringify(r.events)).not.toContain('internal detail');
      expect(r.events.at(-1)?.data.status).toBe('failed');
    }
    const failed = (await s.rows()).filter(
      (m) => m?.role === 'assistant' && m.content.status === 'failed',
    );
    expect(failed).toHaveLength(4);
  });

  it('stops a tool loop at the configured step limit', async () => {
    const s = await session();
    provider.setScript(() => call('view_cart'));
    const before = stack.toolLog.length;
    const r = await s.say('loop forever');
    expect(eventsOf(r, 'error')[0]?.data.code).toBe('AGENT_STEP_LIMIT');
    expect(stack.toolLog.length - before).toBe(3);
  });

  it('never runs the same state-changing call twice in one reply', async () => {
    const s = await session();
    provider.setScript((ctx) =>
      ctx.turnToolResults.length === 0
        ? {
            toolCalls: [
              { name: 'add_to_cart', input: { dish_id: 'D0001', quantity: 1 } },
              { name: 'add_to_cart', input: { quantity: 1, dish_id: 'D0001' } },
            ],
          }
        : { text: 'ok' },
    );
    const r = await s.say('add D0001');
    expect(eventsOf(r, 'tool_call_blocked')[0]?.data.code).toBe('DUPLICATE_CALL');
    const cart = await prisma.cart.findUniqueOrThrow({
      where: { userId: s.userId },
      include: { items: true },
    });
    expect(cart.items[0]?.quantity).toBe(1);
  });

  it('malformed tool arguments are returned to the model as errors and never executed', async () => {
    const s = await session();
    provider.setScript((ctx) =>
      ctx.turnToolResults.length === 0
        ? call('add_to_cart', { dish_id: 'D0001', quantity: 'two' })
        : { text: 'Please tell me a number.' },
    );
    const r = await s.say('add some D0001');
    expect(eventsOf(r, 'tool_call_result')[0]?.data).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENTS' },
    });
    expect(stack.toolLog.at(-1)?.code).toBe('INVALID_ARGUMENTS');
    const cart = await prisma.cart.findUniqueOrThrow({
      where: { userId: s.userId },
      include: { items: true },
    });
    expect(cart.items).toHaveLength(0);
  });

  it('validates the request before streaming (JSON errors, never a stream)', async () => {
    const s = await session();
    const path = `/v1/conversations/${s.conversationId}/messages`;
    const cases: [unknown, number, string][] = [
      [{ message: '', clientMessageId: newMessageId() }, 400, 'VALIDATION_ERROR'],
      [{ message: 'x'.repeat(2001), clientMessageId: newMessageId() }, 400, 'VALIDATION_ERROR'],
      [{ message: 'hi', clientMessageId: 'bad id!' }, 400, 'VALIDATION_ERROR'],
      [{ message: 'hi' }, 400, 'VALIDATION_ERROR'],
      [
        {
          message: 'hi',
          clientMessageId: newMessageId(),
          approval: { confirmationId: 'x', grantedBy: 'model' },
        },
        400,
        'VALIDATION_ERROR',
      ],
      [{ message: 'y'.repeat(20_000), clientMessageId: newMessageId() }, 413, 'PAYLOAD_TOO_LARGE'],
    ];
    for (const [body, status, code] of cases) {
      const r = await api(stack, 'POST', path, s.token, body);
      expect([r.status, r.json?.error?.code]).toEqual([status, code]);
    }
    const text = await api(stack, 'POST', path, s.token, 'hello', { 'content-type': 'text/plain' });
    expect(text.status).toBe(415);
    expect(
      await prisma.conversationMessage.count({ where: { conversationId: s.conversationId } }),
    ).toBe(0);
  });
});

describeDb('provider stop reasons and an unavailable MCP server', () => {
  let prisma: PrismaClient;
  beforeAll(() => {
    prisma = testPrisma();
  });
  afterAll(() => prisma.$disconnect());

  const fixed = (step: Awaited<ReturnType<LlmProvider['step']>>): LlmProvider => ({
    name: 'fixed',
    model: 'fixed',
    step: async () => step,
  });

  it('a truncated (max_tokens) step never executes its tool call; a refusal ends politely', async () => {
    const truncated = await startStack(
      prisma,
      fixed({
        parts: [{ type: 'tool_call', id: 't1', name: 'add_to_cart', input: { dish_id: 'D00' } }],
        stopReason: 'max_tokens',
        providerReplay: undefined,
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    );
    const u = await createUserWithToken(prisma);
    const r = await chat(
      truncated,
      u.token,
      await newConversation(truncated, u.token),
      'add a dosa',
    );
    expect(eventsOf(r, 'error')[0]?.data.code).toBe('LLM_BAD_RESPONSE');
    expect(truncated.toolLog).toHaveLength(0);
    await truncated.close();

    const refused = await startStack(
      prisma,
      fixed({
        parts: [],
        stopReason: 'refusal',
        providerReplay: undefined,
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    );
    const r2 = await chat(
      refused,
      u.token,
      await newConversation(refused, u.token),
      'something disallowed',
    );
    expect(r2.text).toMatch(/can’t help with that/);
    expect(r2.events.at(-1)?.data.status).toBe('completed');
    await refused.close();
  });

  it('reports MCP_UNAVAILABLE when the ordering service is down', async () => {
    const stack = await startStack(prisma, createMockProvider(genieBrain));
    await stack.mcp.close();
    const u = await createUserWithToken(prisma);
    const r = await chat(stack, u.token, await newConversation(stack, u.token), 'hi');
    expect(eventsOf(r, 'error')[0]?.data.code).toBe('MCP_UNAVAILABLE');
    expect(r.events.at(-1)?.data.status).toBe('failed');
    await stack.agent.close();
  });
});
