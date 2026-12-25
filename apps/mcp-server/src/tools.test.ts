import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  callTool,
  connect,
  createUserWithToken,
  describeDb,
  type RunningServer,
  startServer,
  testPrisma,
} from './testing/fixtures.js';

describeDb('the eight MCP tools', () => {
  let prisma: PrismaClient;
  let server: RunningServer;
  const clients: Client[] = [];

  beforeAll(async () => {
    prisma = testPrisma();
    server = await startServer(prisma);
  });
  afterAll(async () => {
    for (const c of clients) await c.close();
    await server.close();
    await prisma.$disconnect();
  });

  async function user(options: Parameters<typeof createUserWithToken>[1] = {}) {
    const created = await createUserWithToken(prisma, options);
    const client = await connect(server.url, created.token);
    clients.push(client);
    return { ...created, client };
  }

  async function placeSimpleOrder(client: Client, quantity = 1) {
    expect((await callTool(client, 'add_to_cart', { dish_id: 'D0001', quantity })).isError).toBe(
      false,
    );
    const preview = await callTool(client, 'preview_order');
    expect(preview.isError).toBe(false);
    const placed = await callTool(client, 'place_order', {
      confirmation_id: preview.data.confirmationId,
    });
    expect(placed.isError).toBe(false);
    return placed.data;
  }

  it('search_restaurants: filters, closed restaurants listed, other cities not orderable', async () => {
    const { client } = await user();
    const all = await callTool(client, 'search_restaurants', { limit: 25 });
    expect(all.isError).toBe(false);
    expect(all.data.city).toBe('Bengaluru');
    expect(all.data.restaurants.find((r: { id: string }) => r.id === 'R013')).toMatchObject({
      isOpen: false,
      orderable: false,
    });
    const filtered = await callTool(client, 'search_restaurants', {
      cuisine: 'South Indian',
      max_budget: 300,
      min_rating: 4,
      max_eta_minutes: 60,
      limit: 5,
    });
    expect(filtered.isError).toBe(false);
    for (const r of filtered.data.restaurants) {
      expect(r).toMatchObject({ cuisine: 'South Indian' });
      expect(r.rating).toBeGreaterThanOrEqual(4);
      expect(r.lowestMatchingPricePaise).toBeLessThanOrEqual(30000);
      expect(r.eta.totalMinutes).toBeLessThanOrEqual(60);
    }
    const spice = await callTool(client, 'search_restaurants', { name_query: 'Spice House 7' });
    expect(spice.data).toMatchObject({ total: 0, restaurants: [] });
    const hyd = await callTool(client, 'search_restaurants', {
      city: 'Hyderabad',
      name_query: 'Spice House',
    });
    expect(hyd.data.restaurants.every((r: { orderable: boolean }) => !r.orderable)).toBe(true);
    const bad = await callTool(client, 'search_restaurants', { allergens: ['nuts'] });
    expect(bad.isError).toBe(true);
    expect(bad.data.error.code).toBe('INVALID_FILTERS');
  });

  it('get_menu: full menu with dataset values, works for a closed restaurant, unknown ID is an error', async () => {
    const { client } = await user();
    const menu = await callTool(client, 'get_menu', { restaurant_id: 'R001' });
    expect(menu.isError).toBe(false);
    expect(menu.data.dishes).toHaveLength(25);
    expect(menu.data.dishes[0]).toMatchObject({
      id: 'D0001',
      pricePaise: 34300,
      priceRupees: '343.00',
      vegType: 'veg',
      jainFriendly: false,
      allergens: [],
      spiceLevel: 4,
      prepMinutes: 10,
      rating: 4.1,
      eligible: true,
    });
    expect(
      menu.data.dishes.find((d: { id: string }) => d.id === 'D0010').ineligibleReasons[0].code,
    ).toBe('ALLERGEN_CONFLICT');
    const closed = await callTool(client, 'get_menu', {
      restaurant_id: 'R013',
      only_eligible: true,
      max_price: 200,
    });
    expect(closed.isError).toBe(false);
    expect(closed.data.restaurant).toMatchObject({ isOpen: false, orderable: false });
    expect(
      closed.data.dishes.every(
        (d: { eligible: boolean; pricePaise: number }) => d.eligible && d.pricePaise <= 20000,
      ),
    ).toBe(true);
    const unknown = await callTool(client, 'get_menu', { restaurant_id: 'R999' });
    expect(unknown).toMatchObject({
      isError: true,
      data: { error: { code: 'RESTAURANT_NOT_FOUND' } },
    });
  });

  it('add_to_cart: add, increment, set, remove; invalid quantities rejected', async () => {
    const { client } = await user();
    expect(
      (await callTool(client, 'add_to_cart', { dish_id: 'D0001', quantity: 2 })).data.items[0]
        .quantity,
    ).toBe(2);
    expect(
      (await callTool(client, 'add_to_cart', { dish_id: 'D0001', quantity: 3, mode: 'add' })).data
        .items[0].quantity,
    ).toBe(5);
    expect(
      (await callTool(client, 'add_to_cart', { dish_id: 'D0001', quantity: 1, mode: 'set' })).data
        .items[0].quantity,
    ).toBe(1);
    for (const quantity of [0, -1, 1.5, 51]) {
      const r = await callTool(client, 'add_to_cart', { dish_id: 'D0001', quantity, mode: 'set' });
      expect(r).toMatchObject({ isError: true, data: { error: { code: 'QUANTITY_INVALID' } } });
    }
    expect(
      (await callTool(client, 'add_to_cart', { dish_id: 'D0001', mode: 'set' })).data.error.code,
    ).toBe('QUANTITY_INVALID');
    const removed = await callTool(client, 'add_to_cart', { dish_id: 'D0001', mode: 'remove' });
    expect(removed.data.items).toEqual([]);
  });

  it('add_to_cart: diet, allergen and city rejections; mixed-restaurant conflict needs explicit replace_cart', async () => {
    const { client } = await user();
    expect((await callTool(client, 'add_to_cart', { dish_id: 'D0002' })).data.error.code).toBe(
      'DIET_CONFLICT',
    );
    expect((await callTool(client, 'add_to_cart', { dish_id: 'D0010' })).data.error.code).toBe(
      'ALLERGEN_CONFLICT',
    );
    expect((await callTool(client, 'add_to_cart', { dish_id: 'D0029' })).data.error.code).toBe(
      'CITY_MISMATCH',
    );
    await callTool(client, 'add_to_cart', { dish_id: 'D0001' });
    const conflict = await callTool(client, 'add_to_cart', { dish_id: 'D0601' });
    expect(conflict).toMatchObject({
      isError: true,
      data: {
        error: {
          code: 'CART_RESTAURANT_CONFLICT',
          details: { cartRestaurantId: 'R001', requestedRestaurantId: 'R025' },
        },
      },
    });
    expect(
      (await callTool(client, 'view_cart')).data.items.map((i: { dishId: string }) => i.dishId),
    ).toEqual(['D0001']);
    const replaced = await callTool(client, 'add_to_cart', {
      dish_id: 'D0601',
      quantity: 2,
      mode: 'replace_cart',
    });
    expect(
      replaced.data.items.map((i: { dishId: string; quantity: number }) => [i.dishId, i.quantity]),
    ).toEqual([['D0601', 2]]);
  });

  it('view_cart: current prices, totals and issues', async () => {
    const { client } = await user({ budgetPaise: 50000 });
    await callTool(client, 'add_to_cart', { dish_id: 'D0001', quantity: 2 });
    const cart = await callTool(client, 'view_cart');
    expect(cart.data).toMatchObject({
      subtotalPaise: 68600,
      totalPaise: 68600,
      totalRupees: '686.00',
      valid: true,
      budget: { status: 'over_budget', overByPaise: 18600 },
    });
  });

  it('preview_order + place_order: valid placement, then the confirmation is single-use', async () => {
    const { client } = await user({ budgetPaise: 50000 });
    await callTool(client, 'add_to_cart', { dish_id: 'D0001', quantity: 2 });
    const preview = await callTool(client, 'preview_order');
    expect(preview.data).toMatchObject({
      totalPaise: 68600,
      requiresHighValueApproval: false,
      budget: { status: 'over_budget' },
    });
    expect(preview.data.confirmationId).toMatch(/^tgc_/);
    expect(preview.text).toMatch(/wait for explicit confirmation/);
    expect(preview.text).toMatch(/WARNING: ₹186\.00 over the user's budget/);
    const placed = await callTool(client, 'place_order', {
      confirmation_id: preview.data.confirmationId,
      idempotency_key: 'mcp-test-0001',
    });
    expect(placed.data).toMatchObject({ status: 'PLACED', totalPaise: 68600, replayed: false });
    const retry = await callTool(client, 'place_order', {
      confirmation_id: preview.data.confirmationId,
      idempotency_key: 'mcp-test-0001',
    });
    expect(retry.data).toMatchObject({ orderId: placed.data.orderId, replayed: true });
    const again = await callTool(client, 'place_order', {
      confirmation_id: preview.data.confirmationId,
    });
    expect(again.data.error.code).toBe('CONFIRMATION_CONSUMED');
    expect(
      (await callTool(client, 'place_order', { confirmation_id: 'yes' })).data.error.code,
    ).toBe('CONFIRMATION_INVALID');
  });

  it('place_order: expired confirmation and cart changed after preview', async () => {
    const { client } = await user();
    await callTool(client, 'add_to_cart', { dish_id: 'D0001' });
    const expired = await callTool(client, 'preview_order');
    server.clock.advanceSeconds(301);
    expect(
      (await callTool(client, 'place_order', { confirmation_id: expired.data.confirmationId })).data
        .error.code,
    ).toBe('CONFIRMATION_EXPIRED');
    server.clock.advanceSeconds(-301);

    const preview = await callTool(client, 'preview_order');
    await callTool(client, 'add_to_cart', { dish_id: 'D0001', quantity: 1 });
    const changed = await callTool(client, 'place_order', {
      confirmation_id: preview.data.confirmationId,
    });
    expect(changed).toMatchObject({
      isError: true,
      data: { error: { code: 'CART_CHANGED', details: { changes: ['cart'] } } },
    });
  });

  it('place_order: a > ₹2,000 order is blocked without a recorded approval, and MCP cannot grant it', async () => {
    const { client, userId } = await user();
    await callTool(client, 'add_to_cart', { dish_id: 'D0001', quantity: 6 });
    const preview = await callTool(client, 'preview_order');
    expect(preview.data).toMatchObject({ totalPaise: 205800, requiresHighValueApproval: true });
    expect(preview.text).toMatch(/must approve it in the Genie app/);
    const blocked = await callTool(client, 'place_order', {
      confirmation_id: preview.data.confirmationId,
    });
    expect(blocked).toMatchObject({
      isError: true,
      data: { error: { code: 'HIGH_VALUE_APPROVAL_REQUIRED' } },
    });
    expect(blocked.text).toMatch(/cannot record that approval/);
    const sneaky = await callTool(client, 'place_order', {
      confirmation_id: preview.data.confirmationId,
      approve_high_value: true,
    });
    expect(sneaky.isError).toBe(true);
    expect(await prisma.order.count({ where: { userId } })).toBe(0);
  });

  it('track_order and cancel_order: own order, simulated flag, terminal-state rejection', async () => {
    const { client } = await user();
    const order = await placeSimpleOrder(client);
    const tracked = await callTool(client, 'track_order', { order_id: order.orderId });
    expect(tracked.data).toMatchObject({
      orderId: order.orderId,
      status: 'PLACED',
      history: [{ status: 'PLACED', simulated: false }],
    });
    const cancelled = await callTool(client, 'cancel_order', {
      order_id: order.orderId,
      reason: 'changed mind',
    });
    expect(cancelled.data.status).toBe('CANCELLED');
    const twice = await callTool(client, 'cancel_order', { order_id: order.orderId });
    expect(twice).toMatchObject({
      isError: true,
      data: { error: { code: 'ORDER_NOT_CANCELLABLE' } },
    });
    expect((await callTool(client, 'track_order', { order_id: 'nope' })).data.error.code).toBe(
      'ORDER_NOT_FOUND',
    );
  });

  it("cross-user: confirmations, tracking and cancellation of another user's data are rejected", async () => {
    const alice = await user();
    const bob = await user();
    await callTool(bob.client, 'add_to_cart', { dish_id: 'D0001' });
    const bobPreview = await callTool(bob.client, 'preview_order');
    const stolen = await callTool(alice.client, 'place_order', {
      confirmation_id: bobPreview.data.confirmationId,
    });
    expect(stolen.data.error.code).toBe('CONFIRMATION_INVALID');
    const bobOrder = await callTool(bob.client, 'place_order', {
      confirmation_id: bobPreview.data.confirmationId,
    });
    expect(bobOrder.isError).toBe(false);
    expect(
      (await callTool(alice.client, 'track_order', { order_id: bobOrder.data.orderId })).data.error
        .code,
    ).toBe('ORDER_NOT_FOUND');
    expect(
      (await callTool(alice.client, 'cancel_order', { order_id: bobOrder.data.orderId })).data.error
        .code,
    ).toBe('ORDER_NOT_FOUND');
    expect(
      (await callTool(bob.client, 'track_order', { order_id: bobOrder.data.orderId })).data.status,
    ).toBe('PLACED');
  });
});
