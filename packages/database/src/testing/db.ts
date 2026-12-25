import { randomBytes } from 'node:crypto';
import { describe, inject } from 'vitest';
import { createPrismaClient } from '../client.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

const sharedUrl = inject('testDatabaseUrl');
const seedUrl = inject('seedTestDatabaseUrl');

/** `describe` when a test database is configured, otherwise `describe.skip`. */
export const describeDb = sharedUrl ? describe : describe.skip;

export function createTestClient(which: 'shared' | 'seed' = 'shared'): PrismaClient {
  const databaseUrl = which === 'seed' ? seedUrl : sharedUrl;
  if (!databaseUrl) throw new Error('No test database configured');
  return createPrismaClient({ databaseUrl, maxConnections: 3 });
}

export function randomHash(): string {
  return randomBytes(32).toString('hex');
}

export async function createEvaluationUser(
  prisma: PrismaClient,
  data: Partial<Prisma.UserCreateInput> = {},
) {
  return prisma.user.create({
    data: {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: ['peanut'],
      isEvaluationUser: true,
      ...data,
    },
  });
}

/** Creates a cart holding one dish, a consumed confirmation and the resulting order. */
export async function createOrderFixture(prisma: PrismaClient, userId: string, dishId = 'D0001') {
  const dish = await prisma.dish.findUniqueOrThrow({ where: { id: dishId } });
  const cart = await prisma.cart.create({
    data: {
      userId,
      restaurantId: dish.restaurantId,
      version: 1,
      items: { create: { dishId, quantity: 2, unitPriceSnapshotPaise: dish.pricePaise } },
    },
  });
  const subtotal = dish.pricePaise * 2;
  const confirmation = await prisma.orderConfirmation.create({
    data: {
      userId,
      cartId: cart.id,
      cartVersion: 1,
      secretHash: randomHash(),
      snapshotHash: randomHash(),
      totalSnapshotPaise: subtotal,
      expiresAt: new Date(Date.now() + 5 * 60_000),
      consumedAt: new Date(),
    },
  });
  const order = await prisma.order.create({
    data: {
      userId,
      restaurantId: dish.restaurantId,
      confirmationId: confirmation.id,
      subtotalPaise: subtotal,
      deliveryFeePaise: 0,
      totalPaise: subtotal,
      deliveryAddressSnapshot: { kind: 'city_reference', city: 'Bengaluru' },
      items: {
        create: {
          dishId,
          dishNameSnapshot: dish.name,
          quantity: 2,
          unitPriceSnapshotPaise: dish.pricePaise,
        },
      },
      statusEvents: { create: { status: 'PLACED' } },
    },
  });
  return { cart, confirmation, order, dish };
}
