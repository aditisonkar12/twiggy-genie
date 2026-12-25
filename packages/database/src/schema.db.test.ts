import { afterAll, beforeAll, expect, it } from 'vitest';
import { getClientSchema, qualifiedTable } from './client.js';
import type { PrismaClient } from './generated/prisma/client.js';
import { seedCatalog } from './seed/catalog.js';
import {
  createEvaluationUser,
  createOrderFixture,
  createTestClient,
  describeDb,
  randomHash,
} from './testing/db.js';

describeDb('database schema (isolated test schema)', () => {
  let prisma: PrismaClient;
  let schema: string;

  beforeAll(async () => {
    prisma = createTestClient('shared');
    schema = getClientSchema(prisma);
    await seedCatalog(prisma);
  });
  afterAll(() => prisma?.$disconnect());

  it('contains every required table', async () => {
    const rows = await prisma.$queryRaw<{ name: string }[]>`
      SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = ${schema} AND table_type = 'BASE TABLE' ORDER BY table_name`;
    expect(rows.map((r) => r.name)).toEqual([
      '_prisma_migrations',
      'access_tokens',
      'addresses',
      'cart_items',
      'carts',
      'conversation_messages',
      'conversations',
      'dishes',
      'idempotency_records',
      'order_confirmations',
      'order_items',
      'order_status_events',
      'orders',
      'restaurants',
      'users',
    ]);
  });

  it('defines the expected foreign keys and delete rules', async () => {
    const rows = await prisma.$queryRaw<{ fk: string }[]>`
      SELECT format('%s.%s -> %s (%s)', c.conrelid::regclass::text, a.attname,
                    c.confrelid::regclass::text,
                    CASE c.confdeltype WHEN 'c' THEN 'cascade' WHEN 'r' THEN 'restrict'
                                       WHEN 'n' THEN 'set null' ELSE c.confdeltype::text END) AS fk
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.connamespace = ${schema}::regnamespace
      ORDER BY 1`;
    const strip = (s: string) => s.replaceAll(`${schema}.`, '').replaceAll('"', '');
    expect(rows.map((r) => strip(r.fk))).toEqual([
      'access_tokens.user_id -> users (cascade)',
      'addresses.user_id -> users (cascade)',
      'cart_items.cart_id -> carts (cascade)',
      'cart_items.dish_id -> dishes (restrict)',
      'carts.restaurant_id -> restaurants (restrict)',
      'carts.user_id -> users (cascade)',
      'conversation_messages.conversation_id -> conversations (cascade)',
      'conversations.user_id -> users (cascade)',
      'dishes.restaurant_id -> restaurants (restrict)',
      'idempotency_records.user_id -> users (cascade)',
      'order_confirmations.cart_id -> carts (cascade)',
      'order_confirmations.user_id -> users (cascade)',
      'order_items.dish_id -> dishes (restrict)',
      'order_items.order_id -> orders (cascade)',
      'order_status_events.order_id -> orders (cascade)',
      'orders.confirmation_id -> order_confirmations (restrict)',
      'orders.restaurant_id -> restaurants (restrict)',
      'orders.user_id -> users (restrict)',
    ]);
  });

  it('enforces unique constraints', async () => {
    const email = `unique-${randomHash().slice(0, 8)}@example.com`;
    await prisma.user.create({
      data: { email, passwordHash: 'x', city: 'Pune', diet: 'nonveg' },
    });
    await expect(
      prisma.user.create({ data: { email, passwordHash: 'y', city: 'Pune', diet: 'veg' } }),
    ).rejects.toMatchObject({ code: 'P2002' });

    const user = await createEvaluationUser(prisma);
    const { cart, confirmation } = await createOrderFixture(prisma, user.id);
    // One cart per user.
    await expect(prisma.cart.create({ data: { userId: user.id } })).rejects.toMatchObject({
      code: 'P2002',
    });
    // One line per dish per cart.
    await expect(
      prisma.cartItem.create({
        data: { cartId: cart.id, dishId: 'D0001', quantity: 1, unitPriceSnapshotPaise: 34300 },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    // A confirmation can produce at most one order (replay protection).
    await expect(
      prisma.order.create({
        data: {
          userId: user.id,
          restaurantId: 'R001',
          confirmationId: confirmation.id,
          subtotalPaise: 100,
          deliveryFeePaise: 0,
          totalPaise: 100,
          deliveryAddressSnapshot: {},
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    // Idempotency keys are unique per user; token and confirmation hashes are globally unique.
    await prisma.idempotencyRecord.create({
      data: { userId: user.id, key: 'k1', requestHash: 'h' },
    });
    await expect(
      prisma.idempotencyRecord.create({ data: { userId: user.id, key: 'k1', requestHash: 'h2' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
    const tokenHash = randomHash();
    const expiresAt = new Date(Date.now() + 60_000);
    await prisma.accessToken.create({
      data: { userId: user.id, purpose: 'evaluation', tokenHash, expiresAt },
    });
    await expect(
      prisma.accessToken.create({
        data: { userId: user.id, purpose: 'evaluation', tokenHash, expiresAt },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enforces foreign keys', async () => {
    const user = await createEvaluationUser(prisma);
    const cart = await prisma.cart.create({ data: { userId: user.id } });
    await expect(
      prisma.cartItem.create({
        data: { cartId: cart.id, dishId: 'D9999', quantity: 1, unitPriceSnapshotPaise: 100 },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
    await expect(
      prisma.cart.update({ where: { id: cart.id }, data: { restaurantId: 'R999' } }),
    ).rejects.toMatchObject({ code: 'P2003' });
    // Catalog rows cannot be deleted while referenced.
    await expect(prisma.restaurant.delete({ where: { id: 'R001' } })).rejects.toThrow();
    expect(await prisma.restaurant.count({ where: { id: 'R001' } })).toBe(1);
  });

  it('enforces CHECK constraints and the one-default-address rule', async () => {
    const reject = (promise: Promise<unknown>, constraint: string) =>
      expect(promise).rejects.toThrow(new RegExp(constraint));

    const dishBase = {
      restaurantId: 'R001',
      name: 'Test Dish',
      vegType: 'veg' as const,
      jainFriendly: false,
      spiceLevel: 1,
      allergens: [] as string[],
      pricePaise: 10000,
      prepMinutes: 10,
      rating: 4,
    };
    await reject(
      prisma.dish.create({ data: { ...dishBase, id: 'D9001', allergens: ['sesame'] } }),
      'dishes_allergen_vocabulary',
    );
    await reject(
      prisma.dish.create({
        data: { ...dishBase, id: 'D9002', vegType: 'nonveg', jainFriendly: true },
      }),
      'dishes_jain_implies_veg',
    );
    await reject(
      prisma.dish.create({ data: { ...dishBase, id: 'D9003', pricePaise: 0 } }),
      'dishes_price_positive',
    );
    await reject(
      prisma.dish.create({ data: { ...dishBase, id: 'D9004', spiceLevel: 6 } }),
      'dishes_spice_level_range',
    );
    await reject(prisma.dish.create({ data: { ...dishBase, id: 'X1' } }), 'dishes_id_format');

    await reject(
      prisma.user.create({ data: { email: 'no-password@example.com', city: 'Pune', diet: 'veg' } }),
      'users_registered_have_credentials',
    );
    await reject(
      prisma.user.create({
        data: { email: 'Mixed@Example.com', passwordHash: 'x', city: 'Pune', diet: 'veg' },
      }),
      'users_email_lowercase',
    );

    const user = await createEvaluationUser(prisma);
    const cart = await prisma.cart.create({ data: { userId: user.id } });
    await reject(
      prisma.cartItem.create({
        data: { cartId: cart.id, dishId: 'D0001', quantity: 0, unitPriceSnapshotPaise: 34300 },
      }),
      'cart_items_quantity_range',
    );
    await reject(
      prisma.order.create({
        data: {
          userId: user.id,
          restaurantId: 'R001',
          subtotalPaise: 1000,
          deliveryFeePaise: 500,
          totalPaise: 1400,
          deliveryAddressSnapshot: {},
        },
      }),
      'orders_total_is_sum',
    );

    const address = {
      label: 'Home',
      addressText: 'MG Road',
      latitude: 12.97,
      longitude: 77.59,
      isDefault: true,
    };
    await prisma.address.create({ data: { ...address, userId: user.id } });
    await expect(
      prisma.address.create({ data: { ...address, userId: user.id } }),
    ).rejects.toThrow();
    await prisma.address.create({ data: { ...address, userId: user.id, isDefault: false } });
    expect(await prisma.address.count({ where: { userId: user.id, isDefault: true } })).toBe(1);
  });

  it('stores money as exact integer paise', async () => {
    const columns = await prisma.$queryRaw<{ column: string; type: string }[]>`
      SELECT table_name || '.' || column_name AS column, data_type AS type
      FROM information_schema.columns
      WHERE table_schema = ${schema} AND column_name LIKE '%paise%' ORDER BY 1`;
    expect(columns).toEqual(
      [
        'cart_items.unit_price_snapshot_paise',
        'dishes.price_paise',
        'order_confirmations.total_snapshot_paise',
        'order_items.unit_price_snapshot_paise',
        'orders.delivery_fee_paise',
        'orders.subtotal_paise',
        'orders.total_paise',
        'users.default_budget_paise',
      ].map((column) => ({ column, type: 'integer' })),
    );

    const user = await createEvaluationUser(prisma, { defaultBudgetPaise: 50000 });
    const { order } = await createOrderFixture(prisma, user.id, 'D0001');
    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { items: true },
    });
    expect(stored.subtotalPaise).toBe(68600);
    expect(stored.totalPaise).toBe(stored.subtotalPaise + stored.deliveryFeePaise);
    const lineTotal = stored.items.reduce(
      (sum, i) => sum + i.quantity * i.unitPriceSnapshotPaise,
      0,
    );
    expect(lineTotal).toBe(stored.subtotalPaise);

    // Large values round-trip exactly; a float column would not guarantee this.
    const big = 2_000_000_099; // ₹2,00,00,000.99
    const u2 = await createEvaluationUser(prisma, { defaultBudgetPaise: big });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u2.id } })).defaultBudgetPaise).toBe(
      big,
    );

    // The whole catalog sums exactly in SQL and in JS.
    const [sum] = await prisma.$queryRaw<{ total: bigint }[]>`
      SELECT sum(price_paise)::bigint AS total FROM ${qualifiedTable(prisma, 'dishes')}`;
    const dishes = await prisma.dish.findMany({ select: { pricePaise: true } });
    expect(Number(sum?.total)).toBe(dishes.reduce((s, d) => s + d.pricePaise, 0));
  });
});
