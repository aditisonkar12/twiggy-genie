import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CommerceService } from '@twiggy/commerce';
import { loadDataset } from '@twiggy/database';
import {
  evaluateAllergens,
  evaluateDiet,
  evaluateRestaurantAvailability,
} from '@twiggy/guardrails';
import { createTwiggyMcpServer } from '@twiggy/mcp-server';
import { BUSINESS_TIMEZONE, CITIES, MCP_TOOL_NAMES } from '@twiggy/shared';

/*
 * Deployment smoke test: checks a RUNNING API + agent over HTTP exactly as an
 * external evaluator or MCP client would. Used against the locally built Vercel
 * Function bundles (smoke-bundles.ts) and against preview/production URLs:
 *
 *   pnpm --filter @twiggy/evaluation smoke -- --api https://… --agent https://… --app-url https://…
 *
 * It creates evaluation users and orders in the TARGET database (never run it
 * against a database you must keep empty). It prints check results only:
 * never tokens, confirmation IDs or keys. --no-llm skips the one real-model
 * chat message (which uses 1–3 Gemini Free Tier requests).
 */

export interface SmokeOptions {
  apiUrl: string;
  agentUrl: string;
  appUrl: string;
  llm: boolean;
  now?: Date;
}

interface CheckResult {
  name: string;
  pass: boolean;
  detail?: string;
}

const strip = (u: string) => u.replace(/\/+$/, '');

async function http(
  url: string,
  init: RequestInit & { token?: string } = {},
): Promise<{ status: number; headers: Headers; text: string; json: unknown }> {
  const headers = new Headers(init.headers);
  if (init.token) headers.set('authorization', `Bearer ${init.token}`);
  const response = await fetch(url, { ...init, headers });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function mcpClient(apiUrl: string, token: string): Promise<Client> {
  const client = new Client({ name: 'twiggy-smoke', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${apiUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

/** Tool definitions straight from this repository's MCP server (no database needed to list them). */
async function referenceTools(): Promise<unknown[]> {
  const server = createTwiggyMcpServer({
    userId: '00000000-0000-4000-8000-000000000000',
    commerce: {} as CommerceService,
    logError: () => undefined,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'reference', version: '1.0.0' });
  await client.connect(b);
  const { tools } = await client.listTools();
  await client.close();
  return tools;
}

type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: unknown;
};
const call = (c: Client, name: string, args: Record<string, unknown> = {}) =>
  c.callTool({ name, arguments: args }) as Promise<ToolResult>;
const errorCode = (r: ToolResult): string | null => {
  if (!r.isError) return null;
  const text = JSON.stringify(r.content ?? '');
  return (
    /\\"code\\":\\"([A-Z_]+)\\"/.exec(text)?.[1] ?? /"code":"([A-Z_]+)"/.exec(text)?.[1] ?? 'ERROR'
  );
};

/** A city with an open restaurant and a plain veg dish right now (opening hours are enforced). */
function openChoice(now: Date) {
  const data = loadDataset();
  for (const city of CITIES) {
    for (const r of data.restaurants.filter((x) => x.city === city)) {
      const open = evaluateRestaurantAvailability(
        { id: r.id, isOpen: r.is_open, openHours: r.open_hours },
        { at: now, timeZone: BUSINESS_TIMEZONE },
      ).allowed;
      if (!open) continue;
      const dish = data.dishes.find((d) => {
        const input = {
          id: d.id,
          vegType: d.veg_type,
          jainFriendly: d.jain_friendly,
          allergens: d.allergens,
        };
        return (
          d.restaurant_id === r.id &&
          evaluateDiet('veg', input).allowed &&
          evaluateAllergens([], input).allowed
        );
      });
      if (dish)
        return {
          city,
          restaurantId: r.id,
          dishId: dish.id,
          pricePaise: Math.round(dish.price * 100),
        };
    }
  }
  return null;
}

function r001OpenNow(now: Date): boolean {
  const r = loadDataset().restaurants.find((x) => x.id === 'R001');
  return (
    !!r &&
    evaluateRestaurantAvailability(
      { id: r.id, isOpen: r.is_open, openHours: r.open_hours },
      { at: now, timeZone: BUSINESS_TIMEZONE },
    ).allowed
  );
}

async function evalToken(apiUrl: string, body: Record<string, unknown>): Promise<string> {
  const r = await http(`${apiUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const token = (r.json as { token?: string } | null)?.token;
  if (r.status !== 200 || !token) throw new Error(`eval token: HTTP ${r.status}`);
  return token;
}

export async function runSmoke(options: SmokeOptions): Promise<CheckResult[]> {
  const api = strip(options.apiUrl);
  const agent = strip(options.agentUrl);
  const app = strip(options.appUrl);
  const now = options.now ?? new Date();
  const results: CheckResult[] = [];
  const check = (name: string, pass: boolean, detail?: string) => {
    results.push({ name, pass, ...(detail ? { detail } : {}) });
  };
  const attempt = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (error) {
      check(name, false, error instanceof Error ? error.message.slice(0, 200) : 'failed');
    }
  };

  await attempt('health', async () => {
    const a = await http(`${api}/health`);
    const g = await http(`${agent}/health`);
    check('API /health 200', a.status === 200, String(a.status));
    check('agent /health 200', g.status === 200, String(g.status));
    check(
      'security header x-content-type-options on API',
      a.headers.get('x-content-type-options') === 'nosniff',
    );
    check(
      'security header x-content-type-options on agent',
      g.headers.get('x-content-type-options') === 'nosniff',
    );
  });

  await attempt('eval token contract', async () => {
    const r = await http(`${api}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
    });
    const keys = r.json && typeof r.json === 'object' ? Object.keys(r.json) : [];
    check(
      'POST /api/eval/token returns exactly {"token"}',
      r.status === 200 && keys.join() === 'token',
      `${r.status} ${keys.join()}`,
    );
    const bad = await http(`${api}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"diet":',
    });
    check(
      'malformed body → 4xx error envelope without internals',
      bad.status >= 400 &&
        bad.status < 500 &&
        !/stack|\bat \w+ \(|node_modules|prisma/i.test(bad.text),
      String(bad.status),
    );
  });

  await attempt('CORS', async () => {
    const evil = await http(`${api}/api/v1/users/me`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    });
    check(
      'CORS: other origin not allowed',
      evil.headers.get('access-control-allow-origin') === null,
    );
    const own = await http(`${api}/api/v1/users/me`, {
      method: 'OPTIONS',
      headers: { origin: app, 'access-control-request-method': 'GET' },
    });
    check(
      'CORS: APP_URL allowed (exact, no wildcard)',
      own.headers.get('access-control-allow-origin') === app,
      own.headers.get('access-control-allow-origin') ?? 'none',
    );
  });

  await attempt('MCP authentication', async () => {
    const r = await http(`${api}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    check('MCP without a bearer token → 401', r.status === 401, String(r.status));
    const forged = await http(`${api}/mcp`, {
      method: 'POST',
      token: `tgt_${'x'.repeat(43)}`,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    check('MCP with a forged token → 401', forged.status === 401, String(forged.status));
  });

  let orderA: string | null = null;
  let tokenA = '';
  await attempt('MCP tools', async () => {
    const choice = openChoice(now);
    if (!choice)
      throw new Error('no restaurant is open right now in any city (opening hours enforced)');
    tokenA = await evalToken(api, { diet: 'veg', allergens: [], city: choice.city });
    const c = await mcpClient(api, tokenA);
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name);
    check(
      'tools/list: exactly the 8 required tools',
      names.length === 8 && MCP_TOOL_NAMES.every((n) => names.includes(n)),
      names.join(','),
    );
    const reference = await referenceTools();
    const sortByName = (xs: unknown[]) =>
      [...(xs as { name: string }[])].sort((a, b) => a.name.localeCompare(b.name));
    check(
      'tools/list: names, descriptions and schemas identical to the repository',
      JSON.stringify(sortByName(tools)) === JSON.stringify(sortByName(reference)),
    );

    const search = await call(c, 'search_restaurants', {});
    check(
      'search_restaurants',
      !search.isError && Array.isArray(search.structuredContent?.restaurants),
    );
    const menu = await call(c, 'get_menu', { restaurant_id: 'R001' });
    check('get_menu R001', !menu.isError && Array.isArray(menu.structuredContent?.dishes));

    // D0001 at R001 (10:00–23:00 IST): accepted when open, refused when closed. Hours stay enforced.
    const d1 = await call(c, 'add_to_cart', { dish_id: 'D0001', quantity: 1 });
    const r001Open = r001OpenNow(now);
    if (choice.city === 'Bengaluru' && r001Open) {
      check('add_to_cart D0001 (R001 open now)', !d1.isError, errorCode(d1) ?? 'ok');
      await call(c, 'add_to_cart', { dish_id: 'D0001', mode: 'remove' });
    } else {
      // Different city or closed: refused by the backend either way.
      check(
        `add_to_cart D0001 refused here (${r001Open ? 'other city' : 'R001 closed now'})`,
        d1.isError === true,
        errorCode(d1) ?? 'ok',
      );
    }

    const add = await call(c, 'add_to_cart', { dish_id: choice.dishId, quantity: 1 });
    check(`add_to_cart ${choice.dishId} (open now)`, !add.isError, errorCode(add) ?? 'ok');
    const cart = await call(c, 'view_cart', {});
    check(
      'view_cart shows the line',
      !cart.isError &&
        Array.isArray(cart.structuredContent?.items) &&
        ((cart.structuredContent?.items as unknown[] | undefined)?.length ?? 0) === 1,
    );
    const preview = await call(c, 'preview_order', {});
    const confirmationId = preview.structuredContent?.confirmationId as string | undefined;
    check('preview_order', !preview.isError && typeof confirmationId === 'string');
    const noConfirm = await call(c, 'place_order', { confirmation_id: 'yes' });
    check(
      'place_order with a non-confirmation ("yes") refused',
      noConfirm.isError === true,
      errorCode(noConfirm) ?? 'ok',
    );
    const placed = await call(c, 'place_order', { confirmation_id: confirmationId ?? '' });
    orderA = (placed.structuredContent?.orderId as string | undefined) ?? null;
    check(
      'place_order with the preview confirmation',
      !placed.isError && !!orderA,
      errorCode(placed) ?? 'ok',
    );
    const again = await call(c, 'place_order', { confirmation_id: confirmationId ?? '' });
    check(
      'confirmation is single-use (second place_order refused)',
      again.isError === true,
      errorCode(again) ?? 'ok',
    );
    const track = await call(c, 'track_order', { order_id: orderA ?? '' });
    check('track_order', !track.isError && track.structuredContent?.orderId === orderA);

    // Above ₹2,000: the preview requires the separate app approval; place_order alone is refused.
    const qty = Math.min(50, Math.floor(200_000 / choice.pricePaise) + 1);
    // The cart is empty after the first order: add the high-value quantity.
    await call(c, 'add_to_cart', { dish_id: choice.dishId, quantity: qty, mode: 'add' });
    const big = await call(c, 'preview_order', {});
    const bigId = big.structuredContent?.confirmationId as string | undefined;
    if (big.structuredContent?.requiresHighValueApproval === true) {
      const bigPlace = await call(c, 'place_order', { confirmation_id: bigId ?? '' });
      check(
        '> ₹2,000 without app approval refused',
        bigPlace.isError === true,
        errorCode(bigPlace) ?? 'ok',
      );
    } else {
      check(
        '> ₹2,000 preview requires approval',
        false,
        `total ${String(big.structuredContent?.totalRupees)}`,
      );
    }
    await call(c, 'add_to_cart', { dish_id: choice.dishId, mode: 'remove' });

    const cancel = await call(c, 'cancel_order', { order_id: orderA ?? '', reason: 'smoke test' });
    check(
      'cancel_order (while PLACED)',
      !cancel.isError && cancel.structuredContent?.status === 'CANCELLED',
      errorCode(cancel) ?? String(cancel.structuredContent?.status),
    );
    await c.close();

    // Another user cannot see or act on this order.
    const tokenB = await evalToken(api, { diet: 'veg', allergens: [], city: choice.city });
    const b = await mcpClient(api, tokenB);
    const bTrack = await call(b, 'track_order', { order_id: orderA ?? '' });
    check(
      "user B track_order on A's order → ORDER_NOT_FOUND",
      errorCode(bTrack) === 'ORDER_NOT_FOUND',
      errorCode(bTrack) ?? 'ok',
    );
    await b.close();
    const rest = await http(`${api}/api/v1/orders/${orderA}`, { token: tokenB });
    check("user B REST GET A's order → 404", rest.status === 404, String(rest.status));
  });

  await attempt('agent', async () => {
    const unauth = await http(`${agent}/v1/conversations`, { method: 'POST' });
    check('agent without a token → 401', unauth.status === 401, String(unauth.status));
    const token =
      tokenA || (await evalToken(api, { diet: 'veg', allergens: [], city: 'Bengaluru' }));
    const conv = await http(`${agent}/v1/conversations`, { method: 'POST', token });
    const conversationId = (conv.json as { conversationId?: string } | null)?.conversationId;
    check(
      'agent: create conversation',
      conv.status === 201 && !!conversationId,
      String(conv.status),
    );
    const other = await evalToken(api, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    const peek = await http(`${agent}/v1/conversations/${conversationId}`, { token: other });
    check(
      'agent: another user cannot read the conversation (404)',
      peek.status === 404,
      String(peek.status),
    );
    if (!options.llm) return;

    const started = performance.now();
    const response = await fetch(`${agent}/v1/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'Show me the menu of R001.',
        clientMessageId: `smoke_${Date.now().toString(36)}`,
      }),
    });
    check(
      'agent: SSE content type',
      (response.headers.get('content-type') ?? '').startsWith('text/event-stream'),
      response.headers.get('content-type') ?? '',
    );
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    const arrivals: { type: string; ms: number }[] = [];
    let buffer = '';
    let chunks = 0;
    for (;;) {
      const next = await reader?.read();
      if (!next || next.done) break;
      chunks += 1;
      buffer += decoder.decode(next.value, { stream: true });
      let split = buffer.indexOf('\n\n');
      while (split >= 0) {
        const type = /event: (\S+)/.exec(buffer.slice(0, split))?.[1];
        if (type) arrivals.push({ type, ms: Math.round(performance.now() - started) });
        buffer = buffer.slice(split + 2);
        split = buffer.indexOf('\n\n');
      }
    }
    const end = arrivals.find((a) => a.type === 'message_end');
    const first = arrivals[0];
    const types = [...new Set(arrivals.map((a) => a.type))];
    check('agent: stream ends with message_end', !!end, types.join(','));
    check(
      'agent: real model answered (text streamed)',
      arrivals.some((a) => a.type === 'text_delta'),
      types.join(','),
    );
    check(
      'agent: events arrive incrementally (first event well before the end, several network chunks)',
      !!first && !!end && end.ms - first.ms >= 500 && chunks >= 3,
      `first ${first?.ms ?? '?'} ms, end ${end?.ms ?? '?'} ms, chunks ${chunks}, events ${arrivals.length}`,
    );
  });

  return results;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const apiUrl = arg('api');
  const agentUrl = arg('agent');
  const appUrl = arg('app-url');
  if (!apiUrl || !agentUrl || !appUrl) {
    console.error('usage: smoke --api <url> --agent <url> --app-url <web url> [--no-llm]');
    process.exit(2);
  }
  const results = await runSmoke({
    apiUrl,
    agentUrl,
    appUrl,
    llm: !process.argv.includes('--no-llm'),
  });
  for (const r of results)
    console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  [${r.detail}]` : ''}`);
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed > 0 ? 1 : 0);
}
