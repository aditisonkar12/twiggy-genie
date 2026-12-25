import { type PrismaClient, qualifiedTable } from '@twiggy/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  bearer,
  buildTestApp,
  call,
  describeDb,
  testPrisma,
  uniqueEmail,
} from './testing/fixtures.js';

/*
 * Regression test for intermittent HTTP 500 (Prisma P2028, "Unable to start a
 * transaction in the given time") on signup, evaluation tokens and address
 * changes. Prisma's interactive transactions wait at most `maxWait` (default
 * 2 s) to obtain a pooled connection and begin. Against a remote database a
 * connection can take longer to become available: a new TLS connection over a
 * slow network or to a waking compute, or a pool whose connections are busy.
 * Deterministic reproduction: the pool's connections are held by other
 * transactions for longer than 2 s while signup and evaluation-token run
 * (this failed with HTTP 500 before the fix).
 */
describeDb('API transactions wait long enough for a pooled connection', () => {
  let prisma: PrismaClient;
  let t: ReturnType<typeof buildTestApp>;

  beforeAll(() => {
    prisma = testPrisma(2);
    t = buildTestApp(prisma);
  });
  afterAll(async () => {
    await t.app.close();
    await prisma.$disconnect();
  });

  /** Occupies the pool's only connection for `ms`. */
  const holdConnection = (ms: number) =>
    prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SELECT pg_sleep(${ms / 1000})`);
      },
      { maxWait: 10_000, timeout: ms + 10_000 },
    );

  it('signup and evaluation-token creation succeed while the pool is busy for 2.5 s', async () => {
    const held = Promise.all([holdConnection(2_500), holdConnection(2_500)]);
    await new Promise((r) => setTimeout(r, 100));
    const [signup, evalToken] = await Promise.all([
      call(t.app, {
        method: 'POST',
        url: '/api/auth/signup',
        payload: {
          email: uniqueEmail('pool'),
          password: 'correct horse battery staple',
          city: 'Bengaluru',
          diet: 'veg',
        },
      }),
      call(t.app, {
        method: 'POST',
        url: '/api/eval/token',
        payload: { diet: 'veg', city: 'Bengaluru' },
      }),
    ]);
    await held;
    expect(signup.status).toBe(201);
    expect(evalToken.status).toBe(200);
  });

  it("guard: a default-address change queued 6 s behind another request's address lock still succeeds", async () => {
    // Concurrent default changes for one user are serialized by a row lock
    // (SELECT … FOR UPDATE). This passed before and after the fix: Prisma does
    // not expire a transaction while its query waits on a lock, so lock waits
    // were not the cause of the P2028 failures. Kept as a guard.
    const created = await call(t.app, {
      method: 'POST',
      url: '/api/auth/signup',
      payload: {
        email: uniqueEmail('lock'),
        password: 'correct horse battery staple',
        city: 'Bengaluru',
        diet: 'veg',
      },
    });
    const auth = bearer(created.body.token as string);
    const address = await call(t.app, {
      method: 'POST',
      url: '/api/v1/users/me/addresses',
      headers: auth,
      payload: {
        label: 'Home',
        addressText: 'MG Road',
        latitude: 12.9756,
        longitude: 77.605,
        isDefault: false,
      },
    });
    expect(address.status).toBe(201);
    const locker = testPrisma(1);
    try {
      const held = locker.$transaction(
        async (tx) => {
          const id = address.body.id as string;
          const locked = await tx.$queryRaw<
            { id: string }[]
          >`SELECT id FROM ${qualifiedTable(locker, 'addresses')} WHERE id = ${id}::uuid FOR UPDATE`;
          expect(locked).toHaveLength(1);
          await tx.$executeRawUnsafe('SELECT pg_sleep(6)');
        },
        { maxWait: 10_000, timeout: 20_000 },
      );
      await new Promise((r) => setTimeout(r, 300));
      const setDefault = await call(t.app, {
        method: 'POST',
        url: `/api/v1/users/me/addresses/${address.body.id}/default`,
        headers: auth,
      });
      await held;
      expect(setDefault.status).toBe(200);
      expect(setDefault.body.isDefault).toBe(true);
    } finally {
      await locker.$disconnect();
    }
  }, 60_000);
});
