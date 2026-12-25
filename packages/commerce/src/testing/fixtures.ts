import { createPrismaClient, type Diet, type PrismaClient } from '@twiggy/database';
import { describe, expect, inject } from 'vitest';
import { type CommerceConfig, createCommerceConfig } from '../config.js';
import type { CommerceErrorCode, Result } from '../errors.js';
import { createCommerceService } from '../service.js';

/** Obviously fake secret for tests only. */
export const TEST_SECRET = 'commerce-test-secret-not-a-real-key-0123456789';

const databaseUrl = inject('commerceDatabaseUrl');
export const describeDb = databaseUrl ? describe : describe.skip;

export function testPrisma(): PrismaClient {
  if (!databaseUrl) throw new Error('No commerce test database configured');
  return createPrismaClient({ databaseUrl, maxConnections: 6 });
}

/** An instant given as an IST wall-clock time (the business time zone). */
export const ist = (hhmm: string, date = '2026-12-25'): Date =>
  new Date(`${date}T${hhmm}:00+05:30`);

/** A controllable clock. Services read it on every call. */
export class TestClock {
  constructor(private current: Date) {}
  now = (): Date => new Date(this.current.getTime());
  set(at: Date): void {
    this.current = new Date(at.getTime());
  }
  advanceSeconds(seconds: number): void {
    this.current = new Date(this.current.getTime() + seconds * 1000);
  }
}

export function makeService(
  prisma: PrismaClient,
  options: { at?: Date; config?: Partial<CommerceConfig> } = {},
) {
  const clock = new TestClock(options.at ?? ist('12:00'));
  const service = createCommerceService({
    prisma,
    config: createCommerceConfig({ authSecret: TEST_SECRET, ...options.config }),
    now: clock.now,
  });
  return { service, clock };
}

export async function createUser(
  prisma: PrismaClient,
  data: { city?: string; diet?: Diet; allergens?: string[]; budgetPaise?: number | null } = {},
) {
  return prisma.user.create({
    data: {
      city: data.city ?? 'Bengaluru',
      diet: data.diet ?? 'veg',
      allergens: data.allergens ?? ['peanut'],
      defaultBudgetPaise: data.budgetPaise ?? null,
      isEvaluationUser: true,
    },
  });
}

/** Temporarily changes catalog rows in the THROWAWAY test schema, restoring them afterwards. */
export async function withDishPrice<T>(
  prisma: PrismaClient,
  dishId: string,
  pricePaise: number,
  fn: () => Promise<T>,
) {
  const original = await prisma.dish.findUniqueOrThrow({ where: { id: dishId } });
  await prisma.dish.update({ where: { id: dishId }, data: { pricePaise } });
  try {
    return await fn();
  } finally {
    await prisma.dish.update({ where: { id: dishId }, data: { pricePaise: original.pricePaise } });
  }
}

export async function setDishPrice(prisma: PrismaClient, dishId: string, pricePaise: number) {
  await prisma.dish.update({ where: { id: dishId }, data: { pricePaise } });
}

export function expectOk<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  return result.data;
}

export function expectError<T>(result: Result<T>, code: CommerceErrorCode) {
  if (result.ok) throw new Error(`expected error ${code}, got ok`);
  expect(result.error.code).toBe(code);
  return result.error;
}
