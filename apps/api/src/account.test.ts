import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  bearer,
  buildTestApp,
  call,
  describeDb,
  evalToken,
  signup,
  testPrisma,
} from './testing/fixtures.js';

// Real coordinates near each city (Indiranagar, Koramangala, Whitefield in Bengaluru; Bandra in Mumbai).
const INDIRANAGAR = { latitude: 12.9719, longitude: 77.6412 };
const KORAMANGALA = { latitude: 12.9352, longitude: 77.6245 };
const WHITEFIELD = { latitude: 12.9698, longitude: 77.75 };
const BANDRA = { latitude: 19.0596, longitude: 72.8295 };

describeDb('profile and address management', () => {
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
    token: string,
    payload?: object,
  ) => call(t.app, { method, url, headers: bearer(token), ...(payload ? { payload } : {}) });
  const addAddress = (token: string, body: Record<string, unknown>) =>
    api('POST', '/api/v1/users/me/addresses', token, {
      label: 'Home',
      addressText: 'Some street',
      ...body,
    });

  // --- Profile --------------------------------------------------------------

  it('returns and updates the own profile', async () => {
    const { token } = await signup(t.app, { diet: 'veg', allergens: ['peanut'] });
    expect((await api('GET', '/api/v1/users/me', token)).body).toMatchObject({
      diet: 'veg',
      allergens: ['peanut'],
    });

    expect((await api('PATCH', '/api/v1/users/me', token, { diet: 'eggetarian' })).body.diet).toBe(
      'eggetarian',
    );
    expect(
      (await api('PATCH', '/api/v1/users/me', token, { allergens: [' Dairy ', 'gluten'] })).body
        .allergens,
    ).toEqual(['dairy', 'gluten']);
    const moved = await api('PATCH', '/api/v1/users/me', token, { city: 'pune', budget: 750.5 });
    expect(moved.body).toMatchObject({ city: 'Pune', budgetPaise: 75050, budgetRupees: '750.50' });
    expect(
      (await api('PATCH', '/api/v1/users/me', token, { budget: null })).body.budgetPaise,
    ).toBeNull();
    expect((await api('PATCH', '/api/v1/users/me', token, { name: 'New Name' })).body.name).toBe(
      'New Name',
    );
  });

  it('rejects invalid updates and any attempt to change internal fields', async () => {
    const { token } = await signup(t.app);
    const before = (await api('GET', '/api/v1/users/me', token)).body;
    for (const body of [
      {},
      { diet: 'vegan' },
      { allergens: ['nuts'] },
      { budget: -1 },
      { budget: 0 },
      { city: 'Gotham' },
      { id: '00000000-0000-7000-8000-000000000000' },
      { isEvaluationUser: true },
      { passwordHash: 'x' },
      { email: 'other@example.com' },
      { accountType: 'evaluation' },
    ]) {
      const response = await api('PATCH', '/api/v1/users/me', token, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await api('GET', '/api/v1/users/me', token)).body).toEqual(before);
  });

  it('a profile change never silently bypasses cart guardrails', async () => {
    const { token } = await signup(t.app, { diet: 'veg', allergens: [] });
    expect(
      (await api('POST', '/api/v1/cart/items', token, { dishId: 'D0001', quantity: 1 })).status,
    ).toBe(200);
    expect((await api('PATCH', '/api/v1/users/me', token, { diet: 'jain' })).status).toBe(200);
    const cart = await api('GET', '/api/v1/cart', token);
    expect(cart.body.valid).toBe(false);
    expect(cart.body.items).toHaveLength(1); // flagged, not deleted
    expect(cart.body.items[0].issues[0].code).toBe('DIET_JAIN_CONFLICT');
    const preview = await api('POST', '/api/v1/orders/preview', token);
    expect(preview.status).toBe(422);
    expect(preview.body.error.code).toBe('DIET_JAIN_CONFLICT');
  });

  // --- Addresses ------------------------------------------------------------

  it('creates, lists, updates and deletes addresses; the first becomes default', async () => {
    const { token } = await signup(t.app);
    const first = await addAddress(token, { label: 'Home', ...INDIRANAGAR });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ label: 'Home', isDefault: true, ...INDIRANAGAR });
    const second = await addAddress(token, { label: 'Office', ...KORAMANGALA });
    expect(second.body.isDefault).toBe(false);

    const list = await api('GET', '/api/v1/users/me/addresses', token);
    expect(list.body.addresses.map((a: { label: string }) => a.label)).toEqual(['Home', 'Office']);

    const updated = await api('PATCH', `/api/v1/users/me/addresses/${second.body.id}`, token, {
      label: 'Work',
      ...WHITEFIELD,
    });
    expect(updated.body).toMatchObject({ label: 'Work', ...WHITEFIELD });

    expect(
      (await api('DELETE', `/api/v1/users/me/addresses/${second.body.id}`, token)).status,
    ).toBe(204);
    expect((await api('GET', '/api/v1/users/me/addresses', token)).body.addresses).toHaveLength(1);
    expect(
      (await api('DELETE', `/api/v1/users/me/addresses/${second.body.id}`, token)).status,
    ).toBe(404);
  });

  it("requires real coordinates inside the user's city and never fabricates them", async () => {
    const { token } = await signup(t.app, { city: 'Bengaluru' });
    for (const body of [
      { label: 'x', addressText: 'y' },
      { ...INDIRANAGAR, latitude: undefined },
      { latitude: 'a', longitude: 'b' },
      { ...INDIRANAGAR, latitude: 91 },
    ]) {
      expect((await addAddress(token, body)).status).toBe(400);
    }
    const mumbai = await addAddress(token, BANDRA);
    expect(mumbai.status).toBe(400);
    expect(mumbai.body.error).toMatchObject({
      code: 'ADDRESS_OUTSIDE_CITY',
      details: { city: 'Bengaluru', maxDistanceKm: 40 },
    });
    const created = await addAddress(token, INDIRANAGAR);
    expect(
      (
        await api('PATCH', `/api/v1/users/me/addresses/${created.body.id}`, token, {
          latitude: BANDRA.latitude,
        })
      ).status,
    ).toBe(400);
    expect(
      (await api('PATCH', `/api/v1/users/me/addresses/${created.body.id}`, token, BANDRA)).body
        .error.code,
    ).toBe('ADDRESS_OUTSIDE_CITY');
  });

  it('switching the default keeps exactly one default, even under concurrency', async () => {
    const { token } = await signup(t.app);
    const ids: string[] = [];
    for (const point of [INDIRANAGAR, KORAMANGALA, WHITEFIELD])
      ids.push((await addAddress(token, point)).body.id);
    const set = await api('POST', `/api/v1/users/me/addresses/${ids[1]}/default`, token);
    expect(set.body.isDefault).toBe(true);

    const results = await Promise.all(
      [...ids, ...ids].map((id) => api('POST', `/api/v1/users/me/addresses/${id}/default`, token)),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const list = (await api('GET', '/api/v1/users/me/addresses', token)).body.addresses as {
      isDefault: boolean;
    }[];
    expect(list.filter((a) => a.isDefault)).toHaveLength(1);

    const fresh = await addAddress(token, { ...INDIRANAGAR, isDefault: true });
    const after = (await api('GET', '/api/v1/users/me/addresses', token)).body.addresses as {
      id: string;
      isDefault: boolean;
    }[];
    expect(after.filter((a) => a.isDefault).map((a) => a.id)).toEqual([fresh.body.id]);
  });

  it("user A cannot read, update, delete or default user B's address", async () => {
    const a = await signup(t.app);
    const b = await signup(t.app);
    const address = (await addAddress(b.token, INDIRANAGAR)).body;
    expect((await api('GET', '/api/v1/users/me/addresses', a.token)).body.addresses).toEqual([]);
    for (const [method, url, body] of [
      ['PATCH', `/api/v1/users/me/addresses/${address.id}`, { label: 'pwned' }],
      ['DELETE', `/api/v1/users/me/addresses/${address.id}`, undefined],
      ['POST', `/api/v1/users/me/addresses/${address.id}/default`, undefined],
    ] as const) {
      const response = await api(method, url, a.token, body);
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('ADDRESS_NOT_FOUND');
    }
    expect(
      (await api('GET', '/api/v1/users/me/addresses', b.token)).body.addresses[0],
    ).toMatchObject({ label: 'Home', isDefault: true });
    expect(
      (await api('PATCH', '/api/v1/users/me/addresses/not-a-uuid', a.token, { label: 'x' })).status,
    ).toBe(404);
  });

  it('an address change invalidates an existing preview, and the next preview uses it', async () => {
    const token = await evalToken(t.app, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    await api('POST', '/api/v1/cart/items', token, { dishId: 'D0001', quantity: 1 });
    const preview = await api('POST', '/api/v1/orders/preview', token);
    expect(preview.body.delivery.kind).toBe('city_reference');
    await addAddress(token, { label: 'Hotel', ...INDIRANAGAR });
    const place = await api('POST', '/api/v1/orders', token, {
      confirmationId: preview.body.confirmationId,
    });
    expect(place.status).toBe(409);
    expect(place.body.error).toMatchObject({
      code: 'ADDRESS_CHANGED',
      details: { changes: ['delivery'] },
    });
    const next = await api('POST', '/api/v1/orders/preview', token);
    expect(next.body.delivery).toMatchObject({ kind: 'saved_address', label: 'Hotel' });
  });

  it('a city change is refused while the default address is in the old city', async () => {
    const { token } = await signup(t.app, { city: 'Bengaluru' });
    const address = (await addAddress(token, INDIRANAGAR)).body;
    const refused = await api('PATCH', '/api/v1/users/me', token, { city: 'Mumbai' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'ADDRESS_CITY_CONFLICT',
      details: { addressId: address.id },
    });
    await api('DELETE', `/api/v1/users/me/addresses/${address.id}`, token);
    expect((await api('PATCH', '/api/v1/users/me', token, { city: 'Mumbai' })).body.city).toBe(
      'Mumbai',
    );
  });
});
