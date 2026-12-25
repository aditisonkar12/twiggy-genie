import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  bearer,
  buildTestApp,
  call,
  describeDb,
  evalToken,
  testPrisma,
} from './testing/fixtures.js';

describeDb('commerce REST routes', () => {
  let prisma: PrismaClient;
  let t: ReturnType<typeof buildTestApp>;

  beforeAll(() => {
    prisma = testPrisma();
    t = buildTestApp(prisma);
  });
  afterAll(async () => {
    await t.app.close();
    await prisma.$disconnect();
  });

  const api = (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    token?: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) =>
    call(t.app, {
      method,
      url,
      headers: { ...(token ? bearer(token) : {}), ...headers },
      ...(payload ? { payload } : {}),
    });
  const vegUser = () => evalToken(t.app, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });

  it('rejects every protected route without a valid token', async () => {
    const routes: [string, string][] = [
      ['GET', '/api/v1/users/me'],
      ['PATCH', '/api/v1/users/me'],
      ['GET', '/api/v1/users/me/addresses'],
      ['GET', '/api/v1/restaurants'],
      ['GET', '/api/v1/restaurants/R001'],
      ['GET', '/api/v1/restaurants/R001/menu'],
      ['GET', '/api/v1/cart'],
      ['POST', '/api/v1/cart/items'],
      ['PATCH', '/api/v1/cart/items/x'],
      ['DELETE', '/api/v1/cart/items/x'],
      ['DELETE', '/api/v1/cart'],
      ['POST', '/api/v1/cart/switch-restaurant'],
      ['POST', '/api/v1/orders/preview'],
      ['POST', '/api/v1/orders/approve-high-value'],
      ['POST', '/api/v1/orders'],
      ['GET', '/api/v1/orders'],
      ['GET', '/api/v1/orders/x'],
      ['GET', '/api/v1/orders/x/track'],
      ['POST', '/api/v1/orders/x/cancel'],
    ];
    for (const [method, url] of routes) {
      const response = await call(t.app, { method: method as 'GET', url, payload: {} });
      expect(response.status, `${method} ${url}`).toBe(401);
    }
  });

  it('searches restaurants with query filters, labelling closed ones', async () => {
    const token = await vegUser();
    const result = await api(
      'GET',
      '/api/v1/restaurants?cuisine=street%20food&maxBudget=150&minRating=3&limit=50',
      token,
    );
    expect(result.status).toBe(200);
    expect(result.body.city).toBe('Bengaluru');
    expect(
      result.body.restaurants.every(
        (r: { cuisine: string; lowestMatchingPricePaise: number }) =>
          r.cuisine === 'Street Food' && r.lowestMatchingPricePaise <= 15000,
      ),
    ).toBe(true);
    const all = await api('GET', '/api/v1/restaurants?limit=50', token);
    expect(all.body.restaurants.find((r: { id: string }) => r.id === 'R013')).toMatchObject({
      orderable: false,
      isOpen: false,
    });
    // Extra allergens narrow the match (comma-separated list).
    const narrowed = await api('GET', '/api/v1/restaurants?limit=50&allergens=dairy,gluten', token);
    expect(narrowed.status).toBe(200);
    expect(narrowed.body.total).toBeLessThan(all.body.total);
    expect(narrowed.body.appliedFilters.allergens).toEqual(['dairy', 'gluten']);
    for (const query of [
      'minRating=abc',
      'maxBudget=1.234',
      'limit=500',
      'sort=price',
      'allergens=nuts',
      'city=Gotham',
    ]) {
      const bad = await api('GET', `/api/v1/restaurants?${query}`, token);
      expect(bad.status, query).toBe(400);
      expect(bad.body.error.code).toBe('INVALID_FILTERS');
    }
  });

  it('returns restaurant details and menus; unknown IDs are 404', async () => {
    const token = await vegUser();
    expect((await api('GET', '/api/v1/restaurants/R001', token)).body).toMatchObject({
      id: 'R001',
      orderable: true,
    });
    const menu = await api(
      'GET',
      '/api/v1/restaurants/R001/menu?maxPrice=300&onlyEligible=true',
      token,
    );
    expect(menu.status).toBe(200);
    expect(
      menu.body.dishes.every(
        (d: { pricePaise: number; eligible: boolean }) => d.pricePaise <= 30000 && d.eligible,
      ),
    ).toBe(true);
    expect((await api('GET', '/api/v1/restaurants/R999/menu', token)).body.error.code).toBe(
      'RESTAURANT_NOT_FOUND',
    );
    expect((await api('GET', '/api/v1/restaurants/R999', token)).status).toBe(404);
    expect((await api('GET', '/api/v1/restaurants/R001/menu?onlyEligible=yes', token)).status).toBe(
      400,
    );
  });

  it('runs the cart lifecycle with quantity validation', async () => {
    const token = await vegUser();
    const added = await api('POST', '/api/v1/cart/items', token, { dishId: 'D0001', quantity: 2 });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      totalPaise: 68600,
      items: [{ dishId: 'D0001', quantity: 2 }],
    });
    const itemId = added.body.items[0].itemId as string;
    for (const quantity of [0, -1, 1.5, 51]) {
      const bad = await api('PATCH', `/api/v1/cart/items/${itemId}`, token, { quantity });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('QUANTITY_INVALID');
    }
    expect(
      (await api('PATCH', `/api/v1/cart/items/${itemId}`, token, { quantity: '3' })).body.error
        .code,
    ).toBe('VALIDATION_ERROR');
    expect(
      (await api('PATCH', `/api/v1/cart/items/${itemId}`, token, { quantity: 3 })).body.items[0]
        .quantity,
    ).toBe(3);
    expect((await api('DELETE', `/api/v1/cart/items/${itemId}`, token)).body.items).toEqual([]);
    await api('POST', '/api/v1/cart/items', token, { dishId: 'D0001' });
    expect((await api('DELETE', '/api/v1/cart', token)).body.items).toEqual([]);
  });

  it('rejects client-supplied prices, totals and ownership fields', async () => {
    const token = await vegUser();
    for (const extra of [
      { unitPricePaise: 1 },
      { pricePaise: 1 },
      { userId: 'someone' },
      { totalPaise: 1 },
    ]) {
      const response = await api('POST', '/api/v1/cart/items', token, {
        dishId: 'D0001',
        ...extra,
      });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await api('GET', '/api/v1/cart', token)).body.items).toEqual([]);
  });

  it('enforces diet, allergen and single-restaurant rules', async () => {
    const token = await vegUser();
    const diet = await api('POST', '/api/v1/cart/items', token, { dishId: 'D0002' });
    expect(diet.status).toBe(422);
    expect(diet.body.error.code).toBe('DIET_CONFLICT');
    const allergen = await api('POST', '/api/v1/cart/items', token, { dishId: 'D0010' });
    expect(allergen.status).toBe(422);
    expect(allergen.body.error).toMatchObject({
      code: 'ALLERGEN_CONFLICT',
      violations: [{ code: 'ALLERGEN_CONFLICT' }],
    });
    expect(
      (await api('POST', '/api/v1/cart/items', token, { dishId: 'D0029' })).body.error.code,
    ).toBe('CITY_MISMATCH');
    await api('POST', '/api/v1/cart/items', token, { dishId: 'D0001' });
    const conflict = await api('POST', '/api/v1/cart/items', token, { dishId: 'D0601' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('CART_RESTAURANT_CONFLICT');
    expect((await api('GET', '/api/v1/cart', token)).body.items).toHaveLength(1);
    const switched = await api('POST', '/api/v1/cart/switch-restaurant', token, {
      dishId: 'D0601',
      quantity: 2,
    });
    expect(switched.body.restaurant.id).toBe('R025');
  });

  it('previews, requires and records high-value approval, places, replays, tracks and cancels', async () => {
    const token = await vegUser();
    await api('POST', '/api/v1/cart/items', token, { dishId: 'D0001', quantity: 6 });
    const preview = await api('POST', '/api/v1/orders/preview', token);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      totalPaise: 205800,
      requiresHighValueApproval: true,
      approvalsRequired: ['HIGH_VALUE_APPROVAL_REQUIRED'],
    });
    const confirmationId = preview.body.confirmationId as string;

    const blocked = await api('POST', '/api/v1/orders', token, { confirmationId });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('HIGH_VALUE_APPROVAL_REQUIRED');

    expect(
      (await api('POST', '/api/v1/orders/approve-high-value', token, { confirmationId })).body,
    ).toMatchObject({ approved: true });
    const placed = await api(
      'POST',
      '/api/v1/orders',
      token,
      { confirmationId },
      { 'idempotency-key': 'api-test-key-1' },
    );
    expect(placed.status).toBe(201);
    expect(placed.body).toMatchObject({ status: 'PLACED', totalPaise: 205800, replayed: false });
    const replay = await api('POST', '/api/v1/orders', token, {
      confirmationId,
      idempotencyKey: 'api-test-key-1',
    });
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ orderId: placed.body.orderId, replayed: true });
    const again = await api('POST', '/api/v1/orders', token, { confirmationId });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CONFIRMATION_CONSUMED');
    expect(
      (
        await api(
          'POST',
          '/api/v1/orders',
          token,
          { confirmationId, idempotencyKey: 'a-key-xyz-1' },
          { 'idempotency-key': 'b-key-xyz-2' },
        )
      ).status,
    ).toBe(400);

    const orderId = placed.body.orderId as string;
    expect(
      (await api('GET', '/api/v1/orders', token)).body.orders.map(
        (o: { orderId: string }) => o.orderId,
      ),
    ).toEqual([orderId]);
    expect((await api('GET', `/api/v1/orders/${orderId}`, token)).body.status).toBe('PLACED');
    expect((await api('GET', `/api/v1/orders/${orderId}/track`, token)).body.history).toHaveLength(
      1,
    );
    const cancelled = await api('POST', `/api/v1/orders/${orderId}/cancel`, token, {
      reason: 'test',
    });
    expect(cancelled.body).toMatchObject({ status: 'CANCELLED' });
    const twice = await api('POST', `/api/v1/orders/${orderId}/cancel`, token, {});
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('ORDER_NOT_CANCELLABLE');
  });

  it('rejects missing and invalid confirmations', async () => {
    const token = await vegUser();
    expect((await api('POST', '/api/v1/orders', token, {})).status).toBe(400);
    const invalid = await api('POST', '/api/v1/orders', token, {
      confirmationId: 'yes, I confirm',
    });
    expect(invalid.body.error.code).toBe('CONFIRMATION_INVALID');
    const empty = await api('POST', '/api/v1/orders/preview', token);
    expect(empty.status).toBe(409);
    expect(empty.body.error.code).toBe('CART_EMPTY');
  });

  it('isolates users across carts, confirmations and orders', async () => {
    const alice = await vegUser();
    const bob = await vegUser();
    const bobCart = await api('POST', '/api/v1/cart/items', bob, { dishId: 'D0001', quantity: 1 });
    const bobPreview = await api('POST', '/api/v1/orders/preview', bob);
    expect(
      (await api('DELETE', `/api/v1/cart/items/${bobCart.body.items[0].itemId}`, alice)).body.error
        .code,
    ).toBe('CART_ITEM_NOT_FOUND');
    expect(
      (
        await api('POST', '/api/v1/orders', alice, {
          confirmationId: bobPreview.body.confirmationId,
        })
      ).body.error.code,
    ).toBe('CONFIRMATION_INVALID');
    const bobOrder = await api('POST', '/api/v1/orders', bob, {
      confirmationId: bobPreview.body.confirmationId,
    });
    expect(bobOrder.status).toBe(201);
    for (const [method, url] of [
      ['GET', `/api/v1/orders/${bobOrder.body.orderId}`],
      ['GET', `/api/v1/orders/${bobOrder.body.orderId}/track`],
      ['POST', `/api/v1/orders/${bobOrder.body.orderId}/cancel`],
    ] as const) {
      const response = await api(method, url, alice, method === 'POST' ? {} : undefined);
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('ORDER_NOT_FOUND');
    }
    expect((await api('GET', '/api/v1/orders', alice)).body.orders).toEqual([]);
  });

  it('does not expose the lifecycle simulator', async () => {
    const routes = t.app.printRoutes({ commonPrefix: false });
    expect(routes).not.toMatch(/simulat|advance|transition|sync/i);
    const token = await vegUser();
    for (const url of [
      '/api/v1/orders/x/advance',
      '/api/v1/orders/x/transition',
      '/api/v1/simulator/advance',
      '/api/v1/orders/x/sync',
    ]) {
      expect((await api('POST', url, token, {})).status).toBe(404);
    }
  });
});
