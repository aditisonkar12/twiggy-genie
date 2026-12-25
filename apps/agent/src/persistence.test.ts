import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createMockProvider, type MockProvider } from './llm/mock.js';
import type { LlmProvider, LlmRequest } from './llm/types.js';
import {
  api,
  chat,
  createUserWithToken,
  describeDb,
  eventsOf,
  newConversation,
  type Stack,
  startStack,
  testPrisma,
} from './testing/fixtures.js';
import { genieBrain } from './testing/genie-script.js';

describeDb('conversation persistence (the database is the only source of truth)', () => {
  let prisma: PrismaClient;
  let provider: MockProvider;
  let stack: Stack;

  beforeAll(async () => {
    prisma = testPrisma();
    provider = createMockProvider(genieBrain);
    stack = await startStack(prisma, provider);
  });
  afterAll(async () => {
    await stack.close();
    await prisma.$disconnect();
  });

  it('stores user, assistant and tool records with correct roles and order, and serves a client view without raw tool output', async () => {
    const u = await createUserWithToken(prisma);
    const id = await newConversation(stack, u.token);
    await chat(stack, u.token, id, 'add 2 D0001');
    await chat(stack, u.token, id, 'checkout');
    const rows = await prisma.conversationMessage.findMany({
      where: { conversationId: id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(rows.map((r) => r.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);
    expect(rows.map((r) => (r.content as { kind: string }).kind)).toEqual([
      'user',
      'assistant',
      'tool_results',
      'assistant',
      'user',
      'assistant',
      'tool_results',
      'assistant',
    ]);
    expect(rows[3]?.content).toMatchObject({
      text: 'Your cart has 2 items, total ₹686.00.',
      status: 'completed',
      toolCalls: [],
    });
    expect(rows[6]?.content).toMatchObject({
      results: [
        {
          name: 'preview_order',
          ok: true,
          facts: { totalPaise: 68_600, requiresHighValueApproval: false },
        },
      ],
    });

    const view = await api(stack, 'GET', `/v1/conversations/${id}`, u.token);
    expect(view.status).toBe(200);
    expect(view.json.messages.map((m: { role: string }) => m.role)).toEqual(
      rows.map((r) => r.role),
    );
    expect(view.json.messages[0]).toMatchObject({ role: 'user', text: 'add 2 D0001' });
    expect(view.text).not.toContain('untrusted-data');
    expect(view.json.state.pendingPreview).toMatchObject({
      totalRupees: '686.00',
      requiresHighValueApproval: false,
    });
    expect(view.json.inProgress).toBe(false);
  });

  it('never persists model reasoning or provider replay data, and replays it only within the same turn', async () => {
    const seen: LlmRequest[] = [];
    let n = 0;
    const thinking: LlmProvider = {
      name: 'thinking-mock',
      model: 'mock',
      async step(request) {
        seen.push(request);
        n += 1;
        const replay = [{ type: 'thinking', thinking: 'SECRET-REASONING', signature: 'sig' }];
        return n % 2 === 1
          ? {
              parts: [{ type: 'tool_call', id: `tc_${n}`, name: 'view_cart', input: {} }],
              stopReason: 'tool_use',
              providerReplay: replay,
              usage: { inputTokens: 1, outputTokens: 1 },
            }
          : {
              parts: [{ type: 'text', text: 'Your cart is empty.' }],
              stopReason: 'end_turn',
              providerReplay: replay,
              usage: { inputTokens: 1, outputTokens: 1 },
            };
      },
    };
    const own = await startStack(prisma, thinking);
    try {
      const u = await createUserWithToken(prisma);
      const id = await newConversation(own, u.token);
      await chat(own, u.token, id, 'show my cart');
      await chat(own, u.token, id, 'and again');
      // Step 2 of turn 1 replays the thinking of step 1 (same turn)…
      expect(seen[1]?.messages.some((m) => m.providerReplay !== undefined)).toBe(true);
      // …but turn 2 starts from persisted history: no reasoning at all.
      expect(seen[2]?.messages.every((m) => m.providerReplay === undefined)).toBe(true);
      expect(JSON.stringify(seen[2]?.messages)).not.toContain('SECRET-REASONING');
      const rows = await prisma.conversationMessage.findMany({ where: { conversationId: id } });
      expect(JSON.stringify(rows)).not.toContain('SECRET-REASONING');
      expect(JSON.stringify(rows)).not.toContain('signature');
    } finally {
      await own.close();
    }
  });

  it('state survives a restart: a new agent instance places the order previewed by the old one', async () => {
    const u = await createUserWithToken(prisma);
    const id = await newConversation(stack, u.token);
    await chat(stack, u.token, id, 'add D0005');
    const preview = await chat(stack, u.token, id, 'checkout');
    const confirmationId = eventsOf(preview, 'preview_ready')[0]?.data.confirmationId;

    const restarted = await startStack(prisma, createMockProvider(genieBrain));
    try {
      const placed = await chat(restarted, u.token, id, 'yes');
      expect(eventsOf(placed, 'order_completed')[0]?.data.status).toBe('PLACED');
      expect(restarted.toolLog.find((t) => t.name === 'place_order')?.args.confirmation_id).toBe(
        confirmationId,
      );
    } finally {
      await restarted.close();
    }
  });

  it('sends a bounded history: whole old turns are dropped and older tool output is shortened', async () => {
    const small = await startStack(prisma, provider, {
      agent: { historyTurns: 2, fullResultTurns: 1 },
    });
    provider.setScript(genieBrain);
    try {
      const u = await createUserWithToken(prisma);
      const id = await newConversation(small, u.token);
      for (const text of [
        'show me the menu of R001',
        'show me the menu of R025',
        'find restaurants',
      ])
        await chat(small, u.token, id, text);
      provider.setScript(() => ({ text: 'ok' }));
      await chat(small, u.token, id, 'thanks');
      const last = provider.requests[provider.requests.length - 1];
      const userTexts = last?.messages.flatMap((m) =>
        m.parts.flatMap((p) =>
          m.role === 'user' && p.type === 'text' ? [p.text.split('\n<genie_state>')[0]] : [],
        ),
      );
      expect(userTexts).toEqual(['find restaurants', 'thanks']);
      const results =
        last?.messages.flatMap((m) =>
          m.parts.flatMap((p) => (p.type === 'tool_result' ? [p.content] : [])),
        ) ?? [];
      expect(results).toHaveLength(1);
      expect(results[0]).toMatch(/\[Older result shortened/);
      // The database keeps everything.
      expect(
        await prisma.conversationMessage.count({ where: { conversationId: id, role: 'user' } }),
      ).toBe(4);
    } finally {
      provider.setScript(genieBrain);
      await small.close();
    }
  });

  it("a step's tool calls and results are stored together, so a crash never leaves an unpaired call", async () => {
    const u = await createUserWithToken(prisma);
    const id = await newConversation(stack, u.token);
    provider.setScript((ctx) =>
      ctx.turnToolResults.length === 0
        ? {
            text: 'Looking…',
            toolCalls: [
              { name: 'view_cart', input: {} },
              { name: 'get_menu', input: { restaurant_id: 'R001' } },
            ],
          }
        : { text: 'Here you go.' },
    );
    try {
      await chat(stack, u.token, id, 'cart and menu please');
    } finally {
      provider.setScript(genieBrain);
    }
    const rows = await prisma.conversationMessage.findMany({
      where: { conversationId: id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const assistant = rows[1]?.content as { text: string; toolCalls: { id: string }[] };
    const tools = rows[2]?.content as { results: { toolCallId: string }[] };
    expect(assistant.text).toBe('Looking…');
    expect(tools.results.map((r) => r.toolCallId)).toEqual(assistant.toolCalls.map((c) => c.id));
  });
});
