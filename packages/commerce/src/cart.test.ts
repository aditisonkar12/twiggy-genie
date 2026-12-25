import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  createUser,
  describeDb,
  expectError,
  expectOk,
  ist,
  makeService,
  setDishPrice,
  testPrisma,
} from './testing/fixtures.js';

// Real dataset dishes (Bengaluru, open 10:00-23:00 IST unless noted).
const DOSA = 'D0001'; // R001 veg, ₹343, no allergens
const CHICKEN = 'D0002'; // R001 nonveg
const LEMON_RICE_PEANUT = 'D0010'; // R001 veg, contains peanut
const KADAI_PANEER = 'D0601'; // R025 veg, dairy, ₹272
const R013_DISH = 'D0305'; // R013 (is_open=false), veg
const MUMBAI_DISH = 'D0029'; // R002 Mumbai, veg

describeDb('cart service', () => {
  let prisma: PrismaClient;
  let service: ReturnType<typeof makeService>['service'];
  let user: { id: string };

  beforeAll(() => {
    prisma = testPrisma();
    service = makeService(prisma, { at: ist('12:00') }).service;
  });
  beforeEach(async () => {
    user = await createUser(prisma, { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'] });
  });
  afterAll(() => prisma?.$disconnect());

  it('creates and retrieves an empty cart', async () => {
    const cart = expectOk(await service.viewCart(user.id));
    expect(cart).toMatchObject({
      version: 0,
      items: [],
      restaurant: null,
      totalPaise: 0,
      valid: false,
      issues: [],
    });
    const again = expectOk(await service.viewCart(user.id));
    expect(again.cartId).toBe(cart.cartId);
    expect(await prisma.cart.count({ where: { userId: user.id } })).toBe(1);
  });

  it('adds an item with database prices and exact paise totals', async () => {
    const cart = expectOk(await service.addItem(user.id, { dishId: DOSA, quantity: 2 }));
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0]).toMatchObject({
      dishId: DOSA,
      quantity: 2,
      unitPricePaise: 34300,
      lineTotalPaise: 68600,
      eligible: true,
    });
    expect(cart).toMatchObject({
      subtotalPaise: 68600,
      deliveryFeePaise: 0,
      totalPaise: 68600,
      totalRupees: '686.00',
      valid: true,
      version: 1,
    });
    expect(cart.restaurant).toMatchObject({ id: 'R001', orderable: true });
  });

  it('increments with addItem and sets exactly with setItemQuantity', async () => {
    expectOk(await service.addItem(user.id, { dishId: DOSA, quantity: 2 }));
    expect(
      expectOk(await service.addItem(user.id, { dishId: DOSA, quantity: 3 })).items[0]?.quantity,
    ).toBe(5);
    expect(
      expectOk(await service.setItemQuantity(user.id, { dishId: DOSA, quantity: 1 })).items[0]
        ?.quantity,
    ).toBe(1);
    const cart = expectOk(await service.viewCart(user.id));
    const itemId = cart.items[0]?.itemId as string;
    expect(
      expectOk(await service.setItemQuantity(user.id, { itemId, quantity: 4 })).items[0]?.quantity,
    ).toBe(4);
  });

  it('defaults addItem to quantity 1', async () => {
    expect(expectOk(await service.addItem(user.id, { dishId: DOSA })).items[0]?.quantity).toBe(1);
  });

  it('removes a line and resets the restaurant when the cart empties', async () => {
    expectOk(await service.addItem(user.id, { dishId: DOSA, quantity: 2 }));
    const cart = expectOk(await service.removeItem(user.id, { dishId: DOSA }));
    expect(cart).toMatchObject({ items: [], restaurant: null, totalPaise: 0 });
    expect(
      (await prisma.cart.findUniqueOrThrow({ where: { userId: user.id } })).restaurantId,
    ).toBeNull();
    expectError(await service.removeItem(user.id, { dishId: DOSA }), 'CART_ITEM_NOT_FOUND');
  });

  it('clears the cart explicitly', async () => {
    expectOk(await service.addItem(user.id, { dishId: DOSA, quantity: 2 }));
    expect(expectOk(await service.clearCart(user.id))).toMatchObject({
      items: [],
      restaurant: null,
    });
  });

  it('accepts quantities 1 and 50; rejects 0, negative, fractional, non-numeric and 51 without changes', async () => {
    expectOk(await service.addItem(user.id, { dishId: DOSA, quantity: 1 }));
    expect(
      expectOk(await service.setItemQuantity(user.id, { dishId: DOSA, quantity: 50 })).items[0]
        ?.quantity,
    ).toBe(50);
    const before = expectOk(await service.viewCart(user.id));
    for (const quantity of [
      0,
      -1,
      1.5,
      51,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '2' as unknown as number,
    ]) {
      expectError(
        await service.setItemQuantity(user.id, { dishId: DOSA, quantity }),
        'QUANTITY_INVALID',
      );
      expectError(await service.addItem(user.id, { dishId: DOSA, quantity }), 'QUANTITY_INVALID');
    }
    // An increment that would exceed 50 is rejected too.
    const over = expectError(
      await service.addItem(user.id, { dishId: DOSA, quantity: 1 }),
      'QUANTITY_INVALID',
    );
    expect(over.violations[0]?.details).toMatchObject({ currentQuantity: 50, adding: 1, max: 50 });
    const after = expectOk(await service.viewCart(user.id));
    expect(after.version).toBe(before.version);
    expect(after.items[0]?.quantity).toBe(50);
  });

  it('refuses a second restaurant without touching the cart, and switches only on request', async () => {
    expectOk(await service.addItem(user.id, { dishId: DOSA, quantity: 2 }));
    const conflict = expectError(
      await service.addItem(user.id, { dishId: KADAI_PANEER, quantity: 1 }),
      'CART_RESTAURANT_CONFLICT',
    );
    expect(conflict.details).toMatchObject({
      cartRestaurantId: 'R001',
      requestedRestaurantId: 'R025',
      cartItemCount: 2,
      resolution: 'switchRestaurant',
    });
    const preserved = expectOk(await service.viewCart(user.id));
    expect(preserved.items.map((i) => [i.dishId, i.quantity])).toEqual([[DOSA, 2]]);

    // A disallowed dish cannot be used to wipe the cart either.
    expectError(await service.switchRestaurant(user.id, { dishId: CHICKEN }), 'DIET_CONFLICT');
    expect(expectOk(await service.viewCart(user.id)).items).toHaveLength(1);

    const switched = expectOk(
      await service.switchRestaurant(user.id, { dishId: KADAI_PANEER, quantity: 3 }),
    );
    expect(switched.items.map((i) => [i.dishId, i.quantity])).toEqual([[KADAI_PANEER, 3]]);
    expect(switched.restaurant?.id).toBe('R025');
  });

  it('verifies the dish belongs to the stated restaurant', async () => {
    const error = expectError(
      await service.addItem(user.id, { dishId: DOSA, restaurantId: 'R025' }),
      'DISH_NOT_IN_RESTAURANT',
    );
    expect(error.details).toMatchObject({ actualRestaurantId: 'R001' });
    expectOk(await service.addItem(user.id, { dishId: DOSA, restaurantId: 'R001' }));
    expectError(await service.addItem(user.id, { dishId: 'D9999' }), 'DISH_NOT_FOUND');
    expectError(await service.addItem(user.id, { dishId: 'nope' }), 'DISH_NOT_FOUND');
  });

  it('rejects dishes from another city, closed restaurants, and restricted dishes', async () => {
    expectError(await service.addItem(user.id, { dishId: MUMBAI_DISH }), 'CITY_MISMATCH');
    expectError(await service.addItem(user.id, { dishId: R013_DISH }), 'RESTAURANT_CLOSED');
    expectError(await service.addItem(user.id, { dishId: CHICKEN }), 'DIET_CONFLICT');
    const allergen = expectError(
      await service.addItem(user.id, { dishId: LEMON_RICE_PEANUT }),
      'ALLERGEN_CONFLICT',
    );
    expect(allergen.violations[0]?.details).toMatchObject({ conflictingAllergens: ['peanut'] });
    const jain = await createUser(prisma, { diet: 'jain', allergens: [] });
    expectError(await service.addItem(jain.id, { dishId: DOSA }), 'DIET_JAIN_CONFLICT');
    expect(expectOk(await service.viewCart(user.id)).items).toEqual([]);
  });

  it('rejects adds outside opening hours', async () => {
    const late = makeService(prisma, { at: ist('23:30') }).service;
    expectError(await late.addItem(user.id, { dishId: DOSA }), 'RESTAURANT_NOT_OPEN_NOW');
  });

  it('re-validates existing items on every view (profile changed later)', async () => {
    expectOk(await service.addItem(user.id, { dishId: DOSA, quantity: 1 }));
    await prisma.user.update({ where: { id: user.id }, data: { diet: 'jain' } });
    const cart = expectOk(await service.viewCart(user.id));
    expect(cart.valid).toBe(false);
    expect(cart.items[0]).toMatchObject({ eligible: false });
    expect(cart.items[0]?.issues.map((i) => i.code)).toEqual(['DIET_JAIN_CONFLICT']);
    expect(cart.issues.length).toBeGreaterThan(0);
  });

  it('always uses current database prices, never caller-supplied ones', async () => {
    const cart = expectOk(
      await service.addItem(user.id, {
        dishId: DOSA,
        quantity: 2,
        unitPricePaise: 1,
        pricePaise: 1,
      } as never),
    );
    expect(cart.totalPaise).toBe(68600);
    try {
      await setDishPrice(prisma, DOSA, 35000);
      const repriced = expectOk(await service.viewCart(user.id));
      expect(repriced.items[0]).toMatchObject({
        unitPricePaise: 35000,
        snapshotUnitPricePaise: 34300,
        priceChanged: true,
      });
      expect(repriced.totalPaise).toBe(70000);
    } finally {
      await setDishPrice(prisma, DOSA, 34300);
    }
  });

  it('keeps carts private between users', async () => {
    const other = await createUser(prisma);
    const mine = expectOk(await service.addItem(user.id, { dishId: DOSA, quantity: 2 }));
    const itemId = mine.items[0]?.itemId as string;
    expect(expectOk(await service.viewCart(other.id)).items).toEqual([]);
    expectError(
      await service.setItemQuantity(other.id, { itemId, quantity: 9 }),
      'CART_ITEM_NOT_FOUND',
    );
    expectError(await service.removeItem(other.id, { itemId }), 'CART_ITEM_NOT_FOUND');
    expect(expectOk(await service.viewCart(user.id)).items[0]?.quantity).toBe(2);
    expectError(
      await service.setItemQuantity(user.id, { itemId: 'not-a-uuid', quantity: 2 }),
      'CART_ITEM_NOT_FOUND',
    );
    expectError(
      await service.setItemQuantity(user.id, { quantity: 2 } as never),
      'VALIDATION_ERROR',
    );
  });

  it('serialises concurrent updates: no lost increments and the 50 limit holds', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => service.addItem(user.id, { dishId: DOSA, quantity: 1 })),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    const cart = expectOk(await service.viewCart(user.id));
    expect(cart.items[0]?.quantity).toBe(8);
    expect(cart.version).toBe(8);

    const racer = await createUser(prisma);
    const race = await Promise.all(
      [30, 30].map((q) => service.addItem(racer.id, { dishId: DOSA, quantity: q })),
    );
    expect(race.filter((r) => r.ok)).toHaveLength(1);
    expect(race.filter((r) => !r.ok && r.error.code === 'QUANTITY_INVALID')).toHaveLength(1);
    expect(expectOk(await service.viewCart(racer.id)).items[0]?.quantity).toBe(30);
  });

  it('projects budget and the high-value threshold separately in the cart view', async () => {
    const budgeted = await createUser(prisma, { budgetPaise: 50000 });
    const cart = expectOk(await service.addItem(budgeted.id, { dishId: DOSA, quantity: 2 }));
    expect(cart.budget).toMatchObject({ status: 'over_budget', overByPaise: 18600 });
    expect(cart.highValue.approvalRequired).toBe(false);
  });
});
