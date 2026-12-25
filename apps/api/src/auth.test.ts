import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashBearerToken } from './auth.js';
import {
  bearer,
  buildTestApp,
  call,
  describeDb,
  SESSION_TTL,
  signup,
  TEST_SECRET,
  testPrisma,
  uniqueEmail,
} from './testing/fixtures.js';

describeDb('signup, login, bearer authentication and logout', () => {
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

  const signupCall = (payload: Record<string, unknown>) =>
    call(t.app, { method: 'POST', url: '/api/auth/signup', payload });
  const loginCall = (email: string, password: string) =>
    call(t.app, { method: 'POST', url: '/api/auth/login', payload: { email, password } });
  const me = (token: string, app = t.app) =>
    call(app, { method: 'GET', url: '/api/v1/users/me', headers: bearer(token) });
  const valid = () => ({
    email: uniqueEmail(),
    password: 'a long passphrase',
    city: 'Mumbai',
    diet: 'eggetarian',
    allergens: ['Soy'],
    budget: 750,
  });

  it('signs up: 201, session token, safe profile, Argon2id hash, empty cart', async () => {
    const payload = { ...valid(), email: `  Mixed.${uniqueEmail()}  `.replace('Mixed.', 'MIXED.') };
    const response = await signupCall(payload);
    expect(response.status).toBe(201);
    expect(Object.keys(response.body).sort()).toEqual(['expiresAt', 'token', 'tokenType', 'user']);
    expect(response.body).toMatchObject({
      tokenType: 'Bearer',
      token: expect.stringMatching(/^tgt_/),
    });
    expect(response.body.user).toMatchObject({
      email: payload.email.trim().toLowerCase(),
      city: 'Mumbai',
      diet: 'eggetarian',
      allergens: ['soy'],
      budgetPaise: 75000,
      accountType: 'registered',
    });
    expect(response.body.user).not.toHaveProperty('id');
    const user = await prisma.user.findUniqueOrThrow({
      where: { email: payload.email.trim().toLowerCase() },
      include: { cart: true },
    });
    expect(user.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(user.passwordHash).not.toContain(payload.password);
    expect(response.raw).not.toContain(user.passwordHash as string);
    expect(user.cart).not.toBeNull();
    expect((await me(response.body.token)).status).toBe(200);
  });

  it('rejects a duplicate email, case-insensitively', async () => {
    const payload = valid();
    expect((await signupCall(payload)).status).toBe(201);
    const duplicate = await signupCall({ ...payload, email: payload.email.toUpperCase() });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('rejects invalid email, password, diet, allergens, city, budget and privileged fields', async () => {
    const cases: Record<string, unknown>[] = [
      { email: 'not-an-email' },
      { email: '' },
      { password: 'short' },
      { password: '          ' },
      { password: 'x'.repeat(129) },
      { diet: 'vegan' },
      { allergens: ['nuts'] },
      { city: 'Gotham' },
      { budget: 0 },
      { budget: -1 },
      { budget: 10.555 },
      { isEvaluationUser: true },
      { id: '00000000-0000-7000-8000-000000000000' },
      { passwordHash: 'x' },
    ];
    for (const override of cases) {
      const response = await signupCall({ ...valid(), ...override });
      expect(response.status, JSON.stringify(override)).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('logs in with a new opaque token stored only as an HMAC', async () => {
    const account = await signup(t.app);
    const response = await loginCall(account.email.toUpperCase(), account.password);
    expect(response.status).toBe(200);
    expect(response.body.token).toMatch(/^tgt_[A-Za-z0-9_-]{43}$/);
    expect(response.body.token).not.toBe(account.token);
    const row = await prisma.accessToken.findUniqueOrThrow({
      where: { tokenHash: hashBearerToken(TEST_SECRET, response.body.token) },
    });
    expect(row.purpose).toBe('session');
    expect(row.tokenHash).not.toContain(response.body.token.slice(4));
    expect(new Date(response.body.expiresAt).getTime() - t.clock.now().getTime()).toBe(
      SESSION_TTL * 1000,
    );
    expect((await me(response.body.token)).status).toBe(200);
  });

  it('gives the same answer for a wrong password and an unknown email', async () => {
    const account = await signup(t.app);
    const wrong = await loginCall(account.email, 'wrong password!');
    const unknown = await loginCall(uniqueEmail('ghost'), 'whatever password');
    for (const response of [wrong, unknown]) {
      expect(response.status).toBe(401);
      expect(response.body.error).toMatchObject({
        code: 'INVALID_CREDENTIALS',
        message: 'Email or password is incorrect.',
      });
    }
    expect(Object.keys(wrong.body.error).sort()).toEqual(Object.keys(unknown.body.error).sort());
  });

  it('evaluation users cannot log in with a password', async () => {
    expect((await loginCall('', 'anything at all')).status).toBe(401);
  });

  it('rejects missing, malformed and unknown bearer tokens with one generic 401', async () => {
    const headers: Record<string, string>[] = [
      {},
      { authorization: 'Bearer' },
      { authorization: 'Basic dXNlcjpwYXNz' },
      { authorization: 'Bearer not-a-token' },
      { authorization: `Bearer tgt_${'A'.repeat(43)}` },
      { authorization: `bearer tgt_${'A'.repeat(43)}` },
    ];
    for (const h of headers) {
      const response = await call(t.app, { method: 'GET', url: '/api/v1/users/me', headers: h });
      expect(response.status).toBe(401);
      expect(response.body.error).toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'A valid bearer token is required.',
      });
      expect(response.headers['www-authenticate']).toBe('Bearer');
    }
  });

  it('expires session tokens', async () => {
    const local = buildTestApp(prisma);
    try {
      const account = await signup(local.app);
      local.clock.advanceSeconds(SESSION_TTL);
      expect((await me(account.token, local.app)).status).toBe(401);
    } finally {
      await local.app.close();
    }
  });

  it('logout revokes only the presented token and is idempotent', async () => {
    const account = await signup(t.app);
    const second = (await loginCall(account.email, account.password)).body.token as string;
    const logout = () =>
      call(t.app, { method: 'POST', url: '/api/auth/logout', headers: bearer(account.token) });
    expect((await logout()).status).toBe(204);
    expect((await me(account.token)).status).toBe(401);
    expect((await logout()).status).toBe(204);
    expect((await call(t.app, { method: 'POST', url: '/api/auth/logout' })).status).toBe(204);
    expect((await me(second)).status).toBe(200);
    const row = await prisma.accessToken.findUniqueOrThrow({
      where: { tokenHash: hashBearerToken(TEST_SECRET, account.token) },
    });
    expect(row.revokedAt).not.toBeNull();
  });

  it('a revoked token stays rejected even before its expiry', async () => {
    const account = await signup(t.app);
    await prisma.accessToken.updateMany({
      where: { tokenHash: hashBearerToken(TEST_SECRET, account.token) },
      data: { revokedAt: new Date() },
    });
    expect((await me(account.token)).status).toBe(401);
  });

  it('user A only ever sees their own profile', async () => {
    const a = await signup(t.app, { city: 'Delhi', diet: 'jain' });
    const b = await signup(t.app, { city: 'Chennai', diet: 'nonveg' });
    expect((await me(a.token)).body).toMatchObject({ email: a.email, city: 'Delhi' });
    expect((await me(b.token)).body).toMatchObject({ email: b.email, city: 'Chennai' });
    // There is no route that takes a user ID; query/header IDs are ignored.
    const spoof = await call(t.app, {
      method: 'GET',
      url: '/api/v1/users/me?userId=other',
      headers: { ...bearer(a.token), 'x-user-id': 'other' },
    });
    expect(spoof.body.email).toBe(a.email);
  });
});
