import { hashBearerToken } from '@twiggy/auth';
import type { PrismaClient } from '@twiggy/database';
import { MCP_TOOL_NAMES } from '@twiggy/shared';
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

describeDb('MCP Streamable HTTP transport, tool registration and authentication', () => {
  let prisma: PrismaClient;
  let server: RunningServer;
  let token: string;

  beforeAll(async () => {
    prisma = testPrisma();
    server = await startServer(prisma);
    token = (await createUserWithToken(prisma)).token;
  });
  afterAll(async () => {
    await server.close();
    await prisma.$disconnect();
  });

  // --- Transport --------------------------------------------------------------

  it('initializes with the official SDK client and advertises tools and instructions', async () => {
    const client = await connect(server.url, token);
    expect(client.getServerVersion()).toMatchObject({ name: 'twiggy-genie' });
    expect(client.getServerCapabilities()?.tools).toBeDefined();
    expect(client.getInstructions()).toMatch(/wait for their explicit confirmation/i);
    expect(client.getInstructions()).toContain('<untrusted-data>');
    await client.close();
  });

  it('registers exactly the eight required tools, by exact name, with schemas and descriptions', async () => {
    const client = await connect(server.url, token);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...MCP_TOOL_NAMES]);
    expect(tools).toHaveLength(8);
    for (const tool of tools) {
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(80);
      expect(tool.inputSchema.type).toBe('object');
      expect(
        (tool.inputSchema as { additionalProperties?: unknown }).additionalProperties,
        tool.name,
      ).toBe(false);
      expect(tool.outputSchema?.type, tool.name).toBe('object');
      expect(JSON.stringify(tool.inputSchema)).not.toMatch(/user_?id|price_paise|total/i);
    }
    expect(tools.find((t) => t.name === 'preview_order')?.description).toMatch(
      /MUST show this preview to the user and wait/,
    );
    expect(tools.find((t) => t.name === 'search_restaurants')?.annotations?.readOnlyHint).toBe(
      true,
    );
    expect(tools.find((t) => t.name === 'place_order')?.annotations?.destructiveHint).toBe(true);
    await client.close();
  });

  it('invokes a tool and returns structured content plus text', async () => {
    const client = await connect(server.url, token);
    const cart = await callTool(client, 'view_cart');
    expect(cart.isError).toBe(false);
    expect(cart.data).toMatchObject({ items: [], totalPaise: 0, valid: false });
    expect(cart.text).toMatch(/^The cart is empty\.\n<untrusted-data source="view_cart">/);
    await client.close();
  });

  it('unknown tools and invalid arguments are MCP tool errors, not successes', async () => {
    const client = await connect(server.url, token);
    const unknown = await callTool(client, 'approve_high_value_order', { confirmation_id: 'x' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/not found/i);
    const bad = await callTool(client, 'get_menu', {});
    expect(bad.isError).toBe(true);
    await client.close();
  });

  it('is stateless: no session ID, GET and DELETE are 405', async () => {
    const init = await rawPost(server.url, INITIALIZE, { authorization: `Bearer ${token}` });
    expect(init.status).toBe(200);
    expect(init.headers.get('mcp-session-id')).toBeNull();
    expect(JSON.parse(init.text).result.serverInfo.name).toBe('twiggy-genie');
    for (const method of ['GET', 'DELETE']) {
      const response = await fetch(server.url, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
      });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
    }
  });

  it('rejects invalid protocol requests, unsupported content types and bad Accept headers', async () => {
    const auth = { authorization: `Bearer ${token}` };
    const notJsonRpc = await rawPost(server.url, { hello: 'world' }, auth);
    expect(notJsonRpc.status).toBe(400);
    expect(JSON.parse(notJsonRpc.text)).toMatchObject({
      jsonrpc: '2.0',
      error: { code: expect.any(Number) },
    });
    const text = await fetch(server.url, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'text/plain' },
      body: 'hi',
    });
    expect(text.status).toBe(415);
    const noAccept = await rawPost(server.url, INITIALIZE, { ...auth, accept: 'application/json' });
    expect(noAccept.status).toBe(406);
    const unknownMethod = await rawPost(
      server.url,
      { jsonrpc: '2.0', id: 7, method: 'tools/explode', params: {} },
      auth,
    );
    expect(JSON.parse(unknownMethod.text).error.code).toBe(-32601);
  });

  // --- Authentication ---------------------------------------------------------

  it('rejects missing, malformed and unknown tokens with 401 + WWW-Authenticate', async () => {
    const cases: Record<string, string>[] = [
      {},
      { authorization: 'Bearer' },
      { authorization: 'Basic dXNlcjpwYXNz' },
      { authorization: `Bearer ${token.slice(0, -1)}` },
      { authorization: `Bearer tgt_${'A'.repeat(43)}` },
      { authorization: `bearer ${token}` },
    ];
    for (const headers of cases) {
      const response = await rawPost(server.url, INITIALIZE, headers);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(JSON.parse(response.text)).toEqual({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: a valid bearer token is required.' },
        id: null,
      });
    }
    await expect(connect(server.url, `tgt_${'B'.repeat(43)}`)).rejects.toThrow();
  });

  it('rejects expired and revoked tokens', async () => {
    const shortLived = await createUserWithToken(prisma, { ttlSeconds: 60 });
    const client = await connect(server.url, shortLived.token);
    expect((await callTool(client, 'view_cart')).isError).toBe(false);
    server.clock.advanceSeconds(60);
    await expect(callTool(client, 'view_cart')).rejects.toThrow();
    server.clock.advanceSeconds(-60);

    const revoked = await createUserWithToken(prisma);
    const c2 = await connect(server.url, revoked.token);
    await prisma.accessToken.update({
      where: { tokenHash: hashBearerToken(TEST_SECRET, revoked.token) },
      data: { revokedAt: new Date() },
    });
    await expect(callTool(c2, 'view_cart')).rejects.toThrow();
    expect(
      (await rawPost(server.url, INITIALIZE, { authorization: `Bearer ${revoked.token}` })).status,
    ).toBe(401);
  });

  it('accepts both evaluation tokens and login (session) tokens', async () => {
    for (const purpose of ['evaluation', 'session'] as const) {
      const { token: t } = await createUserWithToken(prisma, { purpose });
      const client = await connect(server.url, t);
      expect((await client.listTools()).tools).toHaveLength(8);
      expect((await callTool(client, 'view_cart')).isError).toBe(false);
      await client.close();
    }
  });

  it('shuts down gracefully', async () => {
    const local = await startServer(prisma);
    const client = await connect(local.url, token);
    expect((await callTool(client, 'view_cart')).isError).toBe(false);
    await local.close();
    await expect(callTool(client, 'view_cart')).rejects.toThrow();
  });
});
