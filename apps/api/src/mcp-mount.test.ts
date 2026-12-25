import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createCommerceConfig } from '@twiggy/commerce';
import type { PrismaClient } from '@twiggy/database';
import { buildMcpApp } from '@twiggy/mcp-server';
import { MCP_TOOL_NAMES } from '@twiggy/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildTestApp, call, describeDb, TEST_SECRET, testPrisma } from './testing/fixtures.js';

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}/mcp`;
}

async function connect(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'api-mount-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

describeDb('MCP mounted in the REST API at /mcp (MCP_URL)', () => {
  let prisma: PrismaClient;
  let api: ReturnType<typeof buildTestApp>;
  let standalone: FastifyInstance;
  let apiMcpUrl: string;
  let standaloneMcpUrl: string;

  beforeAll(async () => {
    prisma = testPrisma();
    api = buildTestApp(prisma);
    apiMcpUrl = await listen(api.app);
    standalone = buildMcpApp({
      prisma,
      commerce: createCommerceConfig({ authSecret: TEST_SECRET }),
      authSecret: TEST_SECRET,
      now: api.clock.now,
    });
    standaloneMcpUrl = await listen(standalone);
  });
  afterAll(async () => {
    await api.app.close();
    await standalone.close();
    await prisma.$disconnect();
  });

  it('a token from POST /api/eval/token works as an MCP bearer token end to end', async () => {
    const issued = await call(api.app, {
      method: 'POST',
      url: '/api/eval/token',
      payload: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 },
    });
    expect(Object.keys(issued.body)).toEqual(['token']);
    const client = await connect(apiMcpUrl, issued.body.token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([...MCP_TOOL_NAMES]);

    const menu = await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } });
    expect(menu.isError).toBeFalsy();
    const add = await client.callTool({
      name: 'add_to_cart',
      arguments: { dish_id: 'D0001', quantity: 2 },
    });
    expect((add.structuredContent as { totalPaise: number }).totalPaise).toBe(68600);
    const peanut = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0010' } });
    expect(peanut.isError).toBe(true);

    // The same user's cart, seen through REST, is the one MCP changed.
    const rest = await call(api.app, {
      method: 'GET',
      url: '/api/v1/cart',
      headers: { authorization: `Bearer ${issued.body.token}` },
    });
    expect(
      rest.body.items.map((i: { dishId: string; quantity: number }) => [i.dishId, i.quantity]),
    ).toEqual([['D0001', 2]]);

    const preview = await client.callTool({ name: 'preview_order', arguments: {} });
    const confirmationId = (preview.structuredContent as { confirmationId: string }).confirmationId;
    const placed = await client.callTool({
      name: 'place_order',
      arguments: { confirmation_id: confirmationId },
    });
    expect(placed.structuredContent).toMatchObject({ status: 'PLACED', totalPaise: 68600 });
    await client.close();
  });

  it('high-value approval recorded through REST lets MCP place_order succeed (and only then)', async () => {
    const issued = await call(api.app, {
      method: 'POST',
      url: '/api/eval/token',
      payload: { diet: 'veg', allergens: [], city: 'Bengaluru' },
    });
    const token = issued.body.token as string;
    const client = await connect(apiMcpUrl, token);
    await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 6 } });
    const preview = await client.callTool({ name: 'preview_order', arguments: {} });
    const confirmationId = (preview.structuredContent as { confirmationId: string }).confirmationId;
    const blocked = await client.callTool({
      name: 'place_order',
      arguments: { confirmation_id: confirmationId },
    });
    expect(blocked.isError).toBe(true);
    const approval = await call(api.app, {
      method: 'POST',
      url: '/api/v1/orders/approve-high-value',
      headers: { authorization: `Bearer ${token}` },
      payload: { confirmationId },
    });
    expect(approval.status).toBe(200);
    const placed = await client.callTool({
      name: 'place_order',
      arguments: { confirmation_id: confirmationId },
    });
    expect(placed.structuredContent).toMatchObject({ status: 'PLACED', totalPaise: 205800 });
    await client.close();
  });

  it('the API mount and the standalone server expose identical tool definitions', async () => {
    const issued = await call(api.app, {
      method: 'POST',
      url: '/api/eval/token',
      payload: { diet: 'nonveg', city: 'Pune' },
    });
    const a = await connect(apiMcpUrl, issued.body.token);
    const b = await connect(standaloneMcpUrl, issued.body.token);
    expect(JSON.stringify((await a.listTools()).tools)).toBe(
      JSON.stringify((await b.listTools()).tools),
    );
    expect(a.getInstructions()).toBe(b.getInstructions());
    await Promise.all([a.close(), b.close()]);
  });

  it('the API still serves /health and rejects unauthenticated MCP calls', async () => {
    expect((await call(api.app, { method: 'GET', url: '/health' })).body).toEqual({
      status: 'ok',
      service: 'api',
    });
    const response = await fetch(apiMcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
  });
});
