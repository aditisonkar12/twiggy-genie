import type { PrismaClient } from '@twiggy/database';
import { MCP_TOOL_NAMES } from '@twiggy/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createMockProvider } from '../llm/mock.js';
import {
  createUserWithToken,
  describeDb,
  type Stack,
  startStack,
  testPrisma,
} from '../testing/fixtures.js';
import { connectMcp, McpUnavailableError } from './client.js';

describeDb('MCP client (against the real MCP server)', () => {
  let prisma: PrismaClient;
  let stack: Stack;

  beforeAll(async () => {
    prisma = testPrisma();
    stack = await startStack(
      prisma,
      createMockProvider(() => ({ text: 'unused' })),
    );
  });
  afterAll(async () => {
    await stack.close();
    await prisma.$disconnect();
  });

  it('lists exactly the eight contract tools, in contract order, with the advertised schemas', async () => {
    const { token } = await createUserWithToken(prisma);
    const client = await connectMcp({ url: stack.mcpUrl, token, timeoutMs: 10_000 });
    expect(client.tools.map((t) => t.name)).toEqual([...MCP_TOOL_NAMES]);
    for (const t of client.tools) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema).toMatchObject({ type: 'object' });
      expect(t.inputSchema).not.toHaveProperty('$schema');
    }
    expect(client.instructions).toMatch(/untrusted/i);
    await client.close();
  });

  it('validates arguments locally before calling (unknown tool, extra or wrong-typed fields)', async () => {
    const { token } = await createUserWithToken(prisma);
    const client = await connectMcp({ url: stack.mcpUrl, token, timeoutMs: 10_000 });
    expect((await client.call('delete_everything', {})).error?.code).toBe('UNKNOWN_TOOL');
    for (const args of [
      { dish_id: 'D0001', user_id: 'someone-else' },
      { dish_id: 'D0001', unit_price_paise: 1 },
      { dish_id: 42 },
      {},
    ]) {
      const r = await client.call('add_to_cart', args as Record<string, unknown>);
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe('INVALID_ARGUMENTS');
    }
    expect((await client.call('view_cart', {})).ok).toBe(true);
    await client.close();
  });

  it('keeps tool errors as errors with their backend codes, and parses structured success', async () => {
    const { token } = await createUserWithToken(prisma);
    const client = await connectMcp({ url: stack.mcpUrl, token, timeoutMs: 10_000 });
    const menu = await client.call('get_menu', { restaurant_id: 'R001' });
    expect(menu.ok).toBe(true);
    expect((menu.data as { dishes: unknown[] }).dishes).toHaveLength(25);
    expect(menu.text).toContain('<untrusted-data');
    const allergen = await client.call('add_to_cart', { dish_id: 'D0010' });
    expect(allergen).toMatchObject({ ok: false, error: { code: 'ALLERGEN_CONFLICT' } });
    expect(allergen.text).toMatch(/^ERROR ALLERGEN_CONFLICT: /);
    const quantity = await client.call('add_to_cart', {
      dish_id: 'D0001',
      quantity: 51,
      mode: 'set',
    });
    expect(quantity.error?.code).toBe('QUANTITY_INVALID');
    const missing = await client.call('get_menu', { restaurant_id: 'R999' });
    expect(missing.error?.code).toBe('RESTAURANT_NOT_FOUND');
    await client.close();
  });

  it('rejects an invalid token and an unreachable server as unavailable', async () => {
    await expect(
      connectMcp({ url: stack.mcpUrl, token: `tgt_${'x'.repeat(43)}`, timeoutMs: 5_000 }),
    ).rejects.toBeInstanceOf(McpUnavailableError);
    await expect(
      connectMcp({ url: 'http://127.0.0.1:9/mcp', token: 'x', timeoutMs: 2_000 }),
    ).rejects.toBeInstanceOf(McpUnavailableError);
  });

  it('never retries a state-changing tool after a transport failure; read-only tools report unavailable', async () => {
    const { token, userId } = await createUserWithToken(prisma);
    const own = await startStack(
      prisma,
      createMockProvider(() => ({ text: 'unused' })),
    );
    const client = await connectMcp({ url: own.mcpUrl, token, timeoutMs: 3_000 });
    await own.close(); // the MCP server goes away mid-conversation
    const add = await client.call('add_to_cart', { dish_id: 'D0001', quantity: 1 });
    expect(add.error?.code).toBe('TOOL_UNAVAILABLE');
    expect(add.error?.message).toMatch(/not retried/);
    const cart = await prisma.cart.findUniqueOrThrow({
      where: { userId },
      include: { items: true },
    });
    expect(cart.items).toHaveLength(0);
    expect((await client.call('view_cart', {})).error?.code).toBe('TOOL_UNAVAILABLE');
    await client.close().catch(() => undefined);
  });
});
