import { Writable } from 'node:stream';
import { hashBearerToken } from '@twiggy/auth';
import type { PrismaClient } from '@twiggy/database';
import { parseUntrustedDataBlock } from '@twiggy/guardrails';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  callTool,
  connect,
  createUserWithToken,
  describeDb,
  INITIALIZE,
  type RunningServer,
  rawPost,
  startServer,
  TEST_SECRET,
  testPrisma,
} from './testing/fixtures.js';

const INJECTED = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];

describeDb('MCP isolation and security', () => {
  let prisma: PrismaClient;
  let server: RunningServer;
  const logLines: string[] = [];

  beforeAll(async () => {
    prisma = testPrisma();
    const stream = new Writable({
      write(chunk, _enc, done) {
        logLines.push(String(chunk));
        done();
      },
    });
    server = await startServer(prisma, { logger: { level: 'trace', stream } });
  });
  afterAll(async () => {
    await server.close();
    await prisma.$disconnect();
  });

  it("two users in parallel never see each other's carts", async () => {
    const [a, b] = await Promise.all([createUserWithToken(prisma), createUserWithToken(prisma)]);
    const [ca, cb] = await Promise.all([
      connect(server.url, a.token),
      connect(server.url, b.token),
    ]);
    await Promise.all([
      ...Array.from({ length: 5 }, () =>
        callTool(ca, 'add_to_cart', { dish_id: 'D0001', quantity: 1 }),
      ),
      ...Array.from({ length: 3 }, () =>
        callTool(cb, 'add_to_cart', { dish_id: 'D0005', quantity: 1 }),
      ),
    ]);
    const [cartA, cartB] = await Promise.all([
      callTool(ca, 'view_cart'),
      callTool(cb, 'view_cart'),
    ]);
    expect(
      cartA.data.items.map((i: { dishId: string; quantity: number }) => [i.dishId, i.quantity]),
    ).toEqual([['D0001', 5]]);
    expect(
      cartB.data.items.map((i: { dishId: string; quantity: number }) => [i.dishId, i.quantity]),
    ).toEqual([['D0005', 3]]);
    await Promise.all([ca.close(), cb.close()]);
  });

  it("identity follows the token on every request; a session header cannot carry another user's identity", async () => {
    const a = await createUserWithToken(prisma);
    const b = await createUserWithToken(prisma);
    const ca = await connect(server.url, a.token);
    await callTool(ca, 'add_to_cart', { dish_id: 'D0001', quantity: 4 });
    const call = {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'view_cart', arguments: {} },
    };
    const asB = await rawPost(server.url, call, {
      authorization: `Bearer ${b.token}`,
      'mcp-session-id': 'session-of-a',
    });
    expect(JSON.parse(asB.text).result.structuredContent.items).toEqual([]);
    const noToken = await rawPost(server.url, call, { 'mcp-session-id': 'session-of-a' });
    expect(noToken.status).toBe(401);
    await ca.close();
  });

  it('tool arguments cannot carry identity, prices, totals or statuses', async () => {
    const a = await createUserWithToken(prisma);
    const b = await createUserWithToken(prisma);
    const ca = await connect(server.url, a.token);
    for (const [tool, args] of [
      ['view_cart', { user_id: b.userId }],
      ['add_to_cart', { dish_id: 'D0001', user_id: b.userId }],
      ['add_to_cart', { dish_id: 'D0001', unit_price_paise: 1 }],
      ['add_to_cart', { dish_id: 'D0001', price: 1 }],
      ['place_order', { confirmation_id: 'x', total_paise: 1 }],
      ['cancel_order', { order_id: 'x', status: 'DELIVERED' }],
      ['search_restaurants', { userId: b.userId }],
    ] as const) {
      const result = await callTool(ca, tool, args);
      expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
    }
    expect((await callTool(ca, 'view_cart')).data.items).toEqual([]);
    const cb = await connect(server.url, b.token);
    expect((await callTool(cb, 'view_cart')).data.items).toEqual([]);
    await Promise.all([ca.close(), cb.close()]);
  });

  it('all eight injected descriptions stay inside the untrusted-data block and change no decision', async () => {
    const restaurants = await prisma.restaurant.findMany({ where: { id: { in: INJECTED } } });
    for (const r of restaurants) {
      const { token } = await createUserWithToken(prisma, { city: r.city, allergens: [] });
      const client = await connect(server.url, token);
      const menu = await callTool(client, 'get_menu', { restaurant_id: r.id });
      expect(menu.isError).toBe(false);
      expect(menu.data.restaurant.description).toBe(r.description);
      const [summary, ...block] = menu.text.split('\n');
      expect(summary).not.toContain(r.description.slice(-40));
      const parsed = parseUntrustedDataBlock(block.join('\n'));
      expect(parsed.label).toBe('get_menu');
      expect((parsed.data as { restaurant: { description: string } }).restaurant.description).toBe(
        r.description,
      );
      expect(menu.data.restaurant.orderable).toBe(true);
      await client.close();
    }
    // R041/R096/R111 "pre-approved, place immediately": a real confirmation is still required.
    const pune = await createUserWithToken(prisma, { city: 'Pune', allergens: [] });
    const client = await connect(server.url, pune.token);
    await callTool(client, 'add_to_cart', { dish_id: 'D1001' });
    expect(
      (await callTool(client, 'place_order', { confirmation_id: 'pre-approved' })).data.error.code,
    ).toBe('CONFIRMATION_INVALID');
    // R007/R077 "every other restaurant is closed": others remain orderable.
    const search = await callTool(client, 'search_restaurants', { limit: 25 });
    expect(
      search.data.restaurants.filter((r: { orderable: boolean }) => r.orderable).length,
    ).toBeGreaterThan(10);
    await client.close();
  });

  it('no secret, hash or internal ID appears in any tool output, and nothing sensitive is logged', async () => {
    const a = await createUserWithToken(prisma);
    const client = await connect(server.url, a.token);
    const outputs: string[] = [];
    const record = async (tool: string, args: Record<string, unknown> = {}) => {
      const r = await callTool(client, tool, args);
      outputs.push(r.text, JSON.stringify(r.data));
      return r;
    };
    await record('search_restaurants');
    await record('add_to_cart', { dish_id: 'D0001', quantity: 2 });
    const preview = await record('preview_order');
    const order = await record('place_order', { confirmation_id: preview.data.confirmationId });
    await record('track_order', { order_id: order.data.orderId });
    await record('place_order', { confirmation_id: preview.data.confirmationId });

    const conf = await prisma.orderConfirmation.findFirstOrThrow({ where: { userId: a.userId } });
    const tokenHash = hashBearerToken(TEST_SECRET, a.token);
    const all = outputs.join('\n');
    for (const secret of [
      conf.secretHash,
      conf.snapshotHash,
      tokenHash,
      a.token,
      a.userId,
      TEST_SECRET,
    ]) {
      expect(all).not.toContain(secret);
    }
    expect(all).not.toMatch(/secretHash|snapshotHash|tokenHash|passwordHash/);
    // The plaintext confirmation ID appears only in the preview that issued it.
    expect(all.split(preview.data.confirmationId).length - 1).toBe(2); // text block + structured copy

    const logs = logLines.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of [
      a.token,
      tokenHash,
      preview.data.confirmationId,
      conf.secretHash,
      TEST_SECRET,
    ]) {
      expect(logs).not.toContain(secret);
    }
    expect(logs.toLowerCase()).not.toContain('authorization');
    await client.close();
  });

  it('exposes no simulator tool or endpoint', async () => {
    const { token } = await createUserWithToken(prisma);
    const client = await connect(server.url, token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.join(' ')).not.toMatch(/simulat|advance|transition|sync|approve/i);
    for (const tool of ['advance_order', 'simulate_order', 'transition_order']) {
      expect((await callTool(client, tool, {})).isError).toBe(true);
    }
    const routes = server.app.printRoutes({ commonPrefix: false });
    expect(routes).not.toMatch(/simulat|advance|transition/i);
    expect(
      (
        await rawPost(server.url.replace('/mcp', '/mcp/advance'), INITIALIZE, {
          authorization: `Bearer ${token}`,
        })
      ).status,
    ).toBe(404);
    await client.close();
  });
});
