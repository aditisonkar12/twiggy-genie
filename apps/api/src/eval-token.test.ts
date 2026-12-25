import type { PrismaClient } from '@twiggy/database';
import { ALLERGENS, DIETS } from '@twiggy/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashBearerToken } from './auth.js';
import {
  bearer,
  buildTestApp,
  call,
  DEFAULT_EVAL_PROFILE,
  describeDb,
  EVAL_TTL,
  evalToken,
  TEST_SECRET,
  testPrisma,
} from './testing/fixtures.js';

describeDb('POST /api/eval/token (competition contract)', () => {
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

  const post = (payload: unknown) =>
    call(t.app, { method: 'POST', url: '/api/eval/token', payload: payload as object });
  const me = (token: string) =>
    call(t.app, { method: 'GET', url: '/api/v1/users/me', headers: bearer(token) });

  it('returns exactly {"token": "..."} for the documented request', async () => {
    const response = await post({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500,
    });
    expect(response.status).toBe(200);
    expect(Object.keys(response.body)).toEqual(['token']);
    expect(response.body.token).toMatch(/^tgt_[A-Za-z0-9_-]{43}$/);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
  });

  it('the token authenticates as the new evaluation user with exactly that profile', async () => {
    const token = await evalToken(t.app, {
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500,
    });
    const profile = await me(token);
    expect(profile.status).toBe(200);
    expect(profile.body).toMatchObject({
      email: null,
      city: 'Bengaluru',
      diet: 'veg',
      allergens: ['peanut'],
      budgetPaise: 50000,
      budgetRupees: '500.00',
      accountType: 'evaluation',
    });
    const cart = await call(t.app, { method: 'GET', url: '/api/v1/cart', headers: bearer(token) });
    expect(cart.status).toBe(200);
    expect(cart.body.items).toEqual([]);
  });

  it.each(DIETS)('accepts diet %s', async (diet) => {
    const token = await evalToken(t.app, { ...DEFAULT_EVAL_PROFILE, diet });
    expect((await me(token)).body.diet).toBe(diet);
  });

  it.each(ALLERGENS)('accepts allergen %s', async (allergen) => {
    const token = await evalToken(t.app, { ...DEFAULT_EVAL_PROFILE, allergens: [allergen] });
    expect((await me(token)).body.allergens).toEqual([allergen]);
  });

  it('normalises allergen case/whitespace and city case; budget and allergens are optional', async () => {
    const token = await evalToken(t.app, {
      diet: 'nonveg',
      allergens: [' Tree_Nut ', 'EGG'],
      city: 'bengaluru',
    });
    expect((await me(token)).body).toMatchObject({
      allergens: ['egg', 'tree_nut'],
      city: 'Bengaluru',
      budgetPaise: null,
    });
    const minimal = await evalToken(t.app, { diet: 'jain', city: 'Pune' });
    expect((await me(minimal)).body).toMatchObject({ allergens: [], budgetPaise: null });
    const nullBudget = await evalToken(t.app, {
      diet: 'jain',
      city: 'Pune',
      allergens: [],
      budget: null,
    });
    expect((await me(nullBudget)).body.budgetPaise).toBeNull();
    const decimal = await evalToken(t.app, { ...DEFAULT_EVAL_PROFILE, budget: 499.5 });
    expect((await me(decimal)).body.budgetPaise).toBe(49950);
  });

  it('ignores unknown extra fields rather than failing the contract', async () => {
    const response = await post({
      ...DEFAULT_EVAL_PROFILE,
      name: 'Evaluator',
      userId: 'someone-else',
    });
    expect(response.status).toBe(200);
    expect(Object.keys(response.body)).toEqual(['token']);
  });

  it('rejects invalid diets, allergens and cities with structured errors', async () => {
    for (const diet of ['vegan', 'VEG', '', null, 1]) {
      const r = await post({ ...DEFAULT_EVAL_PROFILE, diet });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(r.body.error.details.problems[0].field).toBe('diet');
    }
    for (const allergens of [['nuts'], ['milk'], ['tree nut'], 'peanut', [1]]) {
      const r = await post({ ...DEFAULT_EVAL_PROFILE, allergens });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
    }
    const unknown = await post({ ...DEFAULT_EVAL_PROFILE, allergens: ['nuts'] });
    expect(unknown.body.error.violations[0]).toMatchObject({
      code: 'USER_ALLERGEN_UNKNOWN',
      details: { allowed: [...ALLERGENS] },
    });
    for (const city of ['Gotham', 'Bangalore', '', 42]) {
      expect((await post({ ...DEFAULT_EVAL_PROFILE, city })).status).toBe(400);
    }
    expect((await post({ allergens: [], city: 'Pune' })).status).toBe(400);
    expect((await post({ diet: 'veg', allergens: [] })).status).toBe(400);
  });

  it('rejects invalid or non-finite budgets', async () => {
    for (const budget of [0, -5, 1.234, 'abc', '500', true, 2_000_000]) {
      const r = await post({ ...DEFAULT_EVAL_PROFILE, budget });
      expect(r.status, `budget ${String(budget)}`).toBe(400);
      expect(r.body.error.details.problems[0].field).toBe('budget');
    }
    // JSON cannot encode Infinity, but 1e400 parses to it.
    const inf = await call(t.app, {
      method: 'POST',
      url: '/api/eval/token',
      headers: { 'content-type': 'application/json' },
      payload: '{"diet":"veg","allergens":[],"city":"Pune","budget":1e400}',
    });
    expect(inf.status).toBe(400);
  });

  it('rejects malformed bodies', async () => {
    const bad = await call(t.app, {
      method: 'POST',
      url: '/api/eval/token',
      headers: { 'content-type': 'application/json' },
      payload: '{"diet":',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    expect(bad.raw).not.toMatch(/Unexpected|position|JSON\.parse/);
    expect((await call(t.app, { method: 'POST', url: '/api/eval/token' })).status).toBe(400);
    expect((await call(t.app, { method: 'GET', url: '/api/eval/token' })).status).toBe(404);
  });

  it('creates a fresh user and token on every call, even with identical input', async () => {
    const before = await prisma.user.count({ where: { isEvaluationUser: true } });
    const a = await evalToken(t.app);
    const b = await evalToken(t.app);
    expect(a).not.toBe(b);
    expect(await prisma.user.count({ where: { isEvaluationUser: true } })).toBe(before + 2);
    const rows = await prisma.accessToken.findMany({
      where: {
        tokenHash: { in: [hashBearerToken(TEST_SECRET, a), hashBearerToken(TEST_SECRET, b)] },
      },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]?.userId).not.toBe(rows[1]?.userId);
    expect(rows.every((r) => r.purpose === 'evaluation')).toBe(true);
    // Each new user also has an (empty) cart.
    expect(await prisma.cart.count({ where: { userId: { in: rows.map((r) => r.userId) } } })).toBe(
      2,
    );
  });

  it('stores only an HMAC of the token, never the token, and never returns the hash', async () => {
    const response = await post(DEFAULT_EVAL_PROFILE);
    const token = response.body.token as string;
    const row = await prisma.accessToken.findUniqueOrThrow({
      where: { tokenHash: hashBearerToken(TEST_SECRET, token) },
    });
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.tokenHash).not.toContain(token.slice(4));
    expect(response.raw).not.toContain(row.tokenHash);
    expect(
      JSON.stringify(await prisma.accessToken.findMany({ where: { userId: row.userId } })),
    ).not.toContain(token);
  });

  it('enforces the evaluation token lifetime', async () => {
    const local = buildTestApp(prisma);
    try {
      const token = await evalToken(local.app);
      local.clock.advanceSeconds(EVAL_TTL - 1);
      expect(
        (await call(local.app, { method: 'GET', url: '/api/v1/users/me', headers: bearer(token) }))
          .status,
      ).toBe(200);
      local.clock.advanceSeconds(1);
      const expired = await call(local.app, {
        method: 'GET',
        url: '/api/v1/users/me',
        headers: bearer(token),
      });
      expect(expired.status).toBe(401);
      expect(expired.body.error.code).toBe('UNAUTHORIZED');
    } finally {
      await local.app.close();
    }
  });
});
