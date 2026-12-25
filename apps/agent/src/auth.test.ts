import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createMockProvider } from './llm/mock.js';
import {
  api,
  chat,
  createUserWithToken,
  describeDb,
  eventsOf,
  newConversation,
  newMessageId,
  type Stack,
  startStack,
  testPrisma,
} from './testing/fixtures.js';
import { genieBrain } from './testing/genie-script.js';

describeDb('authentication, ownership and per-user isolation', () => {
  let prisma: PrismaClient;
  let stack: Stack;

  beforeAll(async () => {
    prisma = testPrisma();
    stack = await startStack(prisma, createMockProvider(genieBrain));
  });
  afterAll(async () => {
    await stack.close();
    await prisma.$disconnect();
  });

  it("evaluation tokens and login (session) tokens both work, and the user's own token is forwarded to MCP", async () => {
    for (const purpose of ['evaluation', 'session'] as const) {
      const u = await createUserWithToken(prisma, { purpose });
      const id = await newConversation(stack, u.token);
      const before = stack.mcpConnections.length;
      const r = await chat(stack, u.token, id, 'add D0001');
      expect(eventsOf(r, 'tool_call_result')[0]?.data.ok).toBe(true);
      expect(stack.mcpConnections.slice(before)).toEqual([u.token]);
    }
  });

  it('opens a fresh MCP client per message and closes it (never shared across users or requests)', async () => {
    const a = await createUserWithToken(prisma);
    const b = await createUserWithToken(prisma);
    const ca = await newConversation(stack, a.token);
    const cb = await newConversation(stack, b.token);
    const before = stack.mcpConnections.length;
    await Promise.all([
      chat(stack, a.token, ca, 'add 2 D0001'),
      chat(stack, b.token, cb, 'add 3 D0005'),
    ]);
    await chat(stack, a.token, ca, 'show my cart');
    expect(stack.mcpConnections.slice(before).sort()).toEqual([a.token, a.token, b.token].sort());
    expect(stack.openClients()).toBe(0);
    const items = async (userId: string) =>
      (
        await prisma.cart.findUniqueOrThrow({ where: { userId }, include: { items: true } })
      ).items.map((i) => [i.dishId, i.quantity]);
    expect(await items(a.userId)).toEqual([['D0001', 2]]);
    expect(await items(b.userId)).toEqual([['D0005', 3]]);
  });

  it("another user's conversation is indistinguishable from a missing one (404), and nothing is written", async () => {
    const a = await createUserWithToken(prisma);
    const b = await createUserWithToken(prisma);
    const id = await newConversation(stack, a.token);
    await chat(stack, a.token, id, 'add D0001');
    const count = await prisma.conversationMessage.count({ where: { conversationId: id } });

    const read = await api(stack, 'GET', `/v1/conversations/${id}`, b.token);
    const missing = await api(
      stack,
      'GET',
      '/v1/conversations/00000000-0000-4000-8000-000000000000',
      b.token,
    );
    const malformed = await api(stack, 'GET', '/v1/conversations/not-a-uuid', b.token);
    for (const r of [read, missing, malformed]) {
      expect(r.status).toBe(404);
      expect(r.json.error).toMatchObject({ code: 'NOT_FOUND', message: 'Conversation not found.' });
    }
    const post = await chat(stack, b.token, id, 'add 5 D0005');
    expect(post.status).toBe(404);
    expect(await prisma.conversationMessage.count({ where: { conversationId: id } })).toBe(count);
    const list = await api(stack, 'GET', '/v1/conversations', b.token);
    expect(
      list.json.conversations.map((c: { conversationId: string }) => c.conversationId),
    ).not.toContain(id);
  });

  it('never accepts a user ID from the request', async () => {
    const a = await createUserWithToken(prisma);
    const b = await createUserWithToken(prisma);
    const id = await newConversation(stack, a.token);
    for (const extra of [{ userId: b.userId }, { user_id: b.userId }]) {
      const r = await api(stack, 'POST', `/v1/conversations/${id}/messages`, a.token, {
        message: 'hi',
        clientMessageId: newMessageId(),
        ...extra,
      });
      expect(r.status).toBe(400);
    }
    // Creating a conversation ignores any body: it always belongs to the caller.
    const created = await api(stack, 'POST', '/v1/conversations', a.token, { userId: b.userId });
    const row = await prisma.conversation.findUniqueOrThrow({
      where: { id: created.json.conversationId },
    });
    expect(row.userId).toBe(a.userId);
  });

  it("lists only the caller's conversations, newest first, titled by the first message", async () => {
    const u = await createUserWithToken(prisma);
    const first = await newConversation(stack, u.token);
    await chat(stack, u.token, first, 'find restaurants');
    const second = await newConversation(stack, u.token);
    const list = await api(stack, 'GET', '/v1/conversations?limit=10', u.token);
    expect(
      list.json.conversations.map((c: { conversationId: string }) => c.conversationId),
    ).toEqual([second, first]);
    expect(list.json.conversations[1].title).toBe('find restaurants');
    expect((await api(stack, 'GET', '/v1/conversations?limit=0', u.token)).status).toBe(400);
  });

  it('revoked and expired tokens are rejected on every route', async () => {
    const u = await createUserWithToken(prisma);
    const id = await newConversation(stack, u.token);
    await prisma.accessToken.updateMany({
      where: { userId: u.userId },
      data: { revokedAt: new Date() },
    });
    expect((await chat(stack, u.token, id, 'hi')).status).toBe(401);
    expect((await api(stack, 'GET', `/v1/conversations/${id}`, u.token)).status).toBe(401);

    const v = await createUserWithToken(prisma);
    stack.clock.advanceSeconds(3601);
    try {
      const r = await api(stack, 'GET', '/v1/conversations', v.token);
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe('Bearer');
    } finally {
      stack.clock.advanceSeconds(-3601);
    }
  });
});
