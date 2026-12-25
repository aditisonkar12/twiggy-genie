import type { PrismaClient } from '@twiggy/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { CITY_REFERENCE_POINTS, TRAVEL_MODEL } from './geo.js';
import {
  createUser,
  describeDb,
  expectError,
  expectOk,
  ist,
  makeService,
  testPrisma,
} from './testing/fixtures.js';

describeDb('restaurant discovery and menus', () => {
  let prisma: PrismaClient;
  let service: ReturnType<typeof makeService>['service'];
  let vegUser: { id: string };
  let nonvegUser: { id: string };

  beforeAll(async () => {
    prisma = testPrisma();
    service = makeService(prisma, { at: ist('12:00') }).service;
    vegUser = await createUser(prisma, { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'] });
    nonvegUser = await createUser(prisma, { city: 'Bengaluru', diet: 'nonveg', allergens: [] });
  });
  afterAll(() => prisma?.$disconnect());

  const all = (userId: string, filters = {}) =>
    service.searchRestaurants(userId, { limit: 50, ...filters });

  it("defaults to the user's city and returns stable dataset IDs", async () => {
    const result = expectOk(await all(vegUser.id));
    expect(result.city).toBe('Bengaluru');
    expect(result.total).toBe(20);
    expect(result.restaurants.every((r) => r.city === 'Bengaluru' && /^R\d{3}$/.test(r.id))).toBe(
      true,
    );
    expect(result.appliedFilters).toMatchObject({
      profileDiet: 'veg',
      profileAllergens: ['peanut'],
    });
  });

  it('keeps closed restaurants discoverable but not orderable', async () => {
    const result = expectOk(await all(vegUser.id));
    const r013 = result.restaurants.find((r) => r.id === 'R013');
    expect(r013).toMatchObject({
      isOpen: false,
      orderable: false,
      availability: { status: 'closed_by_restaurant' },
    });
    expect(r013?.notOrderableReasons.map((i) => i.code)).toEqual(['RESTAURANT_CLOSED']);
    const r001 = result.restaurants.find((r) => r.id === 'R001');
    expect(r001).toMatchObject({ isOpen: true, orderable: true, notOrderableReasons: [] });
  });

  it('filters by cuisine (exact, case-insensitive) and handles empty results', async () => {
    const result = expectOk(await all(vegUser.id, { cuisine: 'south indian' }));
    expect(result.total).toBeGreaterThan(0);
    expect(result.restaurants.every((r) => r.cuisine === 'South Indian')).toBe(true);
    const none = expectOk(await all(vegUser.id, { cuisine: 'Italian' }));
    expect(none).toMatchObject({ total: 0, restaurants: [], nextOffset: null });
  });

  it('applies the profile diet and lets the request narrow but never loosen it', async () => {
    const nonveg = expectOk(await all(nonvegUser.id, { cuisine: 'South Indian' }));
    const narrowed = expectOk(await all(nonvegUser.id, { cuisine: 'South Indian', diet: 'jain' }));
    const sum = (r: typeof nonveg) => r.restaurants.reduce((s, x) => s + x.matchingDishCount, 0);
    expect(sum(narrowed)).toBeLessThan(sum(nonveg));
    // A veg user asking for nonveg still only gets veg-safe matches.
    const loosen = expectOk(await all(vegUser.id, { diet: 'nonveg' }));
    const strict = expectOk(await all(vegUser.id));
    expect(sum(loosen)).toBe(sum(strict));
  });

  it('adds requested allergens to the profile ones', async () => {
    const base = expectOk(await all(vegUser.id));
    const withDairy = expectOk(await all(vegUser.id, { allergens: ['Dairy'] }));
    const sum = (r: typeof base) => r.restaurants.reduce((s, x) => s + x.matchingDishCount, 0);
    expect(sum(withDairy)).toBeLessThan(sum(base));
    expect(withDairy.restaurants[0]?.matchReasons[0]).toMatch(/without .*dairy/);
  });

  it('filters by maximum price, price band and minimum rating', async () => {
    const cheap = expectOk(await all(vegUser.id, { maxPricePaise: 15000 }));
    expect(cheap.total).toBeGreaterThan(0);
    expect(cheap.restaurants.every((r) => r.lowestMatchingPricePaise <= 15000)).toBe(true);
    expect(cheap.total).toBeLessThan(20);
    const band = expectOk(await all(vegUser.id, { maxPriceBand: 1 }));
    expect(band.restaurants.every((r) => r.priceBand <= 1)).toBe(true);
    const rated = expectOk(await all(vegUser.id, { minRating: 4.5 }));
    expect(rated.restaurants.every((r) => r.rating >= 4.5)).toBe(true);
    expect(rated.restaurants.map((r) => r.rating)).toEqual(
      [...rated.restaurants.map((r) => r.rating)].sort((a, b) => b - a),
    );
  });

  it('filters by maximum ETA using prep + travel time', async () => {
    const generous = expectOk(await all(vegUser.id, { maxEtaMinutes: 120 }));
    const tight = expectOk(await all(vegUser.id, { maxEtaMinutes: 30 }));
    expect(tight.total).toBeLessThan(generous.total);
    for (const r of tight.restaurants) expect(r.eta?.totalMinutes).toBeLessThanOrEqual(30);
  });

  it('computes ETA components from the city reference point (independent check)', async () => {
    const r001 = expectOk(await all(vegUser.id)).restaurants.find((r) => r.id === 'R001');
    const ref = CITY_REFERENCE_POINTS.Bengaluru;
    const toRad = (d: number) => (d * Math.PI) / 180;
    const [lat1, lng1, lat2, lng2] = [13.04221, 77.61355, ref.latitude, ref.longitude];
    const h =
      Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lng2 - lng1) / 2) ** 2;
    const km = 2 * 6371.0088 * Math.asin(Math.sqrt(h));
    const travel = Math.ceil(
      ((km * TRAVEL_MODEL.roadDistanceFactor) / TRAVEL_MODEL.averageSpeedKmph) * 60,
    );
    // Fastest dish eligible for a veg, peanut-free user at R001 takes 10 minutes.
    expect(r001?.eta).toEqual({
      prepMinutes: 10,
      travelMinutes: travel,
      totalMinutes: 10 + travel,
      distanceKm: Math.round(km * 100) / 100,
    });
  });

  it('never substitutes a similarly named restaurant from another city', async () => {
    const exact = expectOk(await all(vegUser.id, { query: 'Spice House 7' }));
    expect(exact).toMatchObject({ city: 'Bengaluru', total: 0, restaurants: [] });
    const elsewhere = expectOk(await all(vegUser.id, { query: 'Spice House', city: 'Hyderabad' }));
    expect(elsewhere.restaurants.map((r) => r.id).sort()).toEqual(['R064', 'R094']);
    for (const r of elsewhere.restaurants) {
      expect(r.orderable).toBe(false);
      expect(r.notOrderableReasons.map((i) => i.code)).toContain('CITY_MISMATCH');
    }
  });

  it('shows other cities only when asked, never orderable', async () => {
    const mumbai = expectOk(await all(vegUser.id, { city: 'Mumbai' }));
    expect(mumbai.total).toBeGreaterThan(0);
    expect(mumbai.restaurants.every((r) => r.city === 'Mumbai' && !r.orderable)).toBe(true);
  });

  it('paginates with a bounded limit', async () => {
    const page1 = expectOk(await service.searchRestaurants(vegUser.id, { limit: 3, offset: 0 }));
    const page2 = expectOk(await service.searchRestaurants(vegUser.id, { limit: 3, offset: 3 }));
    expect(page1.restaurants).toHaveLength(3);
    expect(page1.nextOffset).toBe(3);
    expect(page2.restaurants.map((r) => r.id)).not.toContain(page1.restaurants[0]?.id);
    const defaults = expectOk(await service.searchRestaurants(vegUser.id));
    expect(defaults.restaurants).toHaveLength(10);
  });

  it('rejects invalid filters cleanly', async () => {
    for (const filters of [
      { minRating: 6 },
      { allergens: ['nuts'] },
      { limit: 0 },
      { limit: 51 },
      { maxPricePaise: 99.5 },
      { city: 'Gotham' },
      { unknownFilter: true },
    ]) {
      expectError(await service.searchRestaurants(vegUser.id, filters as never), 'INVALID_FILTERS');
    }
  });

  it('rejects an unknown user', async () => {
    expectError(
      await service.searchRestaurants('00000000-0000-7000-8000-000000000000'),
      'USER_NOT_FOUND',
    );
    expectError(await service.searchRestaurants('not-a-uuid'), 'USER_NOT_FOUND');
  });

  it('returns a full menu with original IDs, rupee display and eligibility labels', async () => {
    const menu = expectOk(await service.getMenu(vegUser.id, 'R001'));
    expect(menu.totalDishes).toBe(25);
    expect(menu.dishes.map((d) => d.id)).toEqual(
      Array.from({ length: 25 }, (_, i) => `D${String(i + 1).padStart(4, '0')}`),
    );
    const d1 = menu.dishes.find((d) => d.id === 'D0001');
    expect(d1).toMatchObject({
      pricePaise: 34300,
      priceRupees: '343.00',
      vegType: 'veg',
      jainFriendly: false,
      allergens: [],
      prepMinutes: 10,
      eligible: true,
    });
    expect(menu.dishes.find((d) => d.id === 'D0002')?.ineligibleReasons.map((v) => v.code)).toEqual(
      ['DIET_CONFLICT'],
    );
    expect(menu.dishes.find((d) => d.id === 'D0010')?.ineligibleReasons.map((v) => v.code)).toEqual(
      ['ALLERGEN_CONFLICT'],
    );
    expect(menu.dishes.find((d) => d.id === 'D0003')).toMatchObject({
      allergens: ['gluten', 'tree_nut'],
    });
  });

  it('narrows the menu with filters', async () => {
    const filtered = expectOk(
      await service.getMenu(vegUser.id, 'R001', {
        maxPricePaise: 30000,
        maxSpiceLevel: 2,
        onlyEligible: true,
      }),
    );
    expect(filtered.dishes.length).toBeGreaterThan(0);
    expect(
      filtered.dishes.every((d) => d.pricePaise <= 30000 && d.spiceLevel <= 2 && d.eligible),
    ).toBe(true);
    expectError(await service.getMenu(vegUser.id, 'R001', { maxSpiceLevel: 9 }), 'INVALID_FILTERS');
  });

  it('serves the menu of a closed restaurant', async () => {
    const menu = expectOk(await service.getMenu(vegUser.id, 'R013'));
    expect(menu.dishes).toHaveLength(25);
    expect(menu.restaurant).toMatchObject({ id: 'R013', isOpen: false, orderable: false });
  });

  it('reports unknown or malformed restaurant IDs as not found', async () => {
    for (const id of ['R999', 'abc', '', 'r001']) {
      expectError(await service.getMenu(vegUser.id, id), 'RESTAURANT_NOT_FOUND');
    }
    expectError(await service.getRestaurant(vegUser.id, 'R999'), 'RESTAURANT_NOT_FOUND');
    expect(expectOk(await service.getRestaurant(vegUser.id, 'R001'))).toMatchObject({
      id: 'R001',
      orderable: true,
    });
  });
});
