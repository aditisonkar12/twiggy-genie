import { afterAll, beforeAll, expect, it } from 'vitest';
import { getClientSchema } from './client.js';
import type { PrismaClient } from './generated/prisma/client.js';
import { seedCatalog } from './seed/catalog.js';
import {
  createEvaluationUser,
  createOrderFixture,
  createTestClient,
  describeDb,
  randomHash,
} from './testing/db.js';

/**
 * Readiness for per-user authorization in later phases: every user-owned
 * record is tied to its owner by a foreign key, and filtering by the
 * authenticated user ID returns only that user's records.
 */
describeDb('user isolation readiness', () => {
  let prisma: PrismaClient;
  let alice: { id: string };
  let bob: { id: string };

  async function populate(userId: string, dishId: string) {
    const fixture = await createOrderFixture(prisma, userId, dishId);
    await prisma.address.create({
      data: {
        userId,
        label: 'Home',
        addressText: 'x',
        latitude: 12.9,
        longitude: 77.6,
        isDefault: true,
      },
    });
    await prisma.accessToken.create({
      data: {
        userId,
        purpose: 'evaluation',
        tokenHash: randomHash(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.conversation.create({
      data: {
        userId,
        messages: { create: { role: 'user', content: { text: `hello from ${userId}` } } },
      },
    });
    await prisma.idempotencyRecord.create({ data: { userId, key: 'place-1', requestHash: 'h' } });
    return fixture;
  }

  beforeAll(async () => {
    prisma = createTestClient('shared');
    await seedCatalog(prisma);
    alice = await createEvaluationUser(prisma, { diet: 'veg', allergens: ['peanut'] });
    bob = await createEvaluationUser(prisma, { diet: 'nonveg', allergens: [], city: 'Mumbai' });
    await populate(alice.id, 'D0001');
    await populate(bob.id, 'D0002');
  });
  afterAll(() => prisma?.$disconnect());

  it('every table with a user_id column has a foreign key to users', async () => {
    const schema = getClientSchema(prisma);
    const rows = await prisma.$queryRaw<{ table: string; has_fk: boolean }[]>`
      SELECT c.table_name AS table,
             EXISTS (
               SELECT 1 FROM pg_constraint k
               JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
               WHERE k.contype = 'f' AND k.conrelid = format('%I.%I', ${schema}::text, c.table_name)::regclass
                 AND a.attname = 'user_id'
                 AND k.confrelid = format('%I.users', ${schema}::text)::regclass
             ) AS has_fk
      FROM information_schema.columns c
      WHERE c.table_schema = ${schema} AND c.column_name = 'user_id'
      ORDER BY 1`;
    expect(rows.map((r) => r.table)).toEqual([
      'access_tokens',
      'addresses',
      'carts',
      'conversations',
      'idempotency_records',
      'order_confirmations',
      'orders',
    ]);
    expect(rows.every((r) => r.has_fk)).toBe(true);
  });

  it("filtering by owner returns only that user's records", async () => {
    for (const user of [alice, bob]) {
      const where = { userId: user.id };
      const [carts, orders, confirmations, addresses, tokens, conversations, idempotency] =
        await Promise.all([
          prisma.cart.findMany({ where }),
          prisma.order.findMany({ where }),
          prisma.orderConfirmation.findMany({ where }),
          prisma.address.findMany({ where }),
          prisma.accessToken.findMany({ where }),
          prisma.conversation.findMany({ where }),
          prisma.idempotencyRecord.findMany({ where }),
        ]);
      for (const rows of [
        carts,
        orders,
        confirmations,
        addresses,
        tokens,
        conversations,
        idempotency,
      ]) {
        expect(rows).toHaveLength(1);
        expect(rows.every((r) => r.userId === user.id)).toBe(true);
      }
    }
  });

  it('child records are reachable only through their owner', async () => {
    const aliceItems = await prisma.cartItem.findMany({ where: { cart: { userId: alice.id } } });
    expect(aliceItems.map((i) => i.dishId)).toEqual(['D0001']);
    const bobOrderItems = await prisma.orderItem.findMany({ where: { order: { userId: bob.id } } });
    expect(bobOrderItems.map((i) => i.dishId)).toEqual(['D0002']);
    const aliceMessages = await prisma.conversationMessage.findMany({
      where: { conversation: { userId: alice.id } },
    });
    expect(aliceMessages).toHaveLength(1);
    expect(aliceMessages[0]?.content).toEqual({ text: `hello from ${alice.id}` });
    const bobEvents = await prisma.orderStatusEvent.findMany({
      where: { order: { userId: bob.id } },
    });
    expect(bobEvents.map((e) => e.status)).toEqual(['PLACED']);
  });

  it("an owner-scoped lookup cannot reach another user's record by ID", async () => {
    const bobOrder = await prisma.order.findFirstOrThrow({ where: { userId: bob.id } });
    // The access pattern later services must use: match on id AND authenticated owner.
    expect(
      await prisma.order.findFirst({ where: { id: bobOrder.id, userId: alice.id } }),
    ).toBeNull();
    const bobCart = await prisma.cart.findFirstOrThrow({ where: { userId: bob.id } });
    const updated = await prisma.cart.updateMany({
      where: { id: bobCart.id, userId: alice.id },
      data: { version: { increment: 1 } },
    });
    expect(updated.count).toBe(0);
  });

  it('order history is protected from user deletion; other user data cascades', async () => {
    await expect(prisma.user.delete({ where: { id: bob.id } })).rejects.toMatchObject({
      code: 'P2003',
    });

    const carol = await createEvaluationUser(prisma);
    await prisma.cart.create({
      data: {
        userId: carol.id,
        items: { create: { dishId: 'D0001', quantity: 1, unitPriceSnapshotPaise: 34300 } },
      },
    });
    await prisma.accessToken.create({
      data: {
        userId: carol.id,
        purpose: 'evaluation',
        tokenHash: randomHash(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.user.delete({ where: { id: carol.id } });
    expect(await prisma.cart.count({ where: { userId: carol.id } })).toBe(0);
    expect(await prisma.cartItem.count({ where: { cart: { userId: carol.id } } })).toBe(0);
    expect(await prisma.accessToken.count({ where: { userId: carol.id } })).toBe(0);
  });
});
