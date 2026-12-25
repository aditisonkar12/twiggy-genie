import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DATASET_FILES, loadDataset, resolveDatasetDir, sha256 } from '../dataset/dataset.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createTestClient, describeDb } from '../testing/db.js';
import { seedCatalog } from './catalog.js';
import { verifyCatalog } from './verify.js';

const dir = resolveDatasetDir();
const hashFiles = () =>
  Object.fromEntries(DATASET_FILES.map((f) => [f, sha256(readFileSync(join(dir, f)))]));

// Tests in this file run in order against a migrated schema that starts EMPTY.
describeDb('catalog seed (dedicated empty schema)', () => {
  let prisma: PrismaClient;
  const dataset = loadDataset(dir);
  const hashesBefore = hashFiles();

  beforeAll(async () => {
    prisma = createTestClient('seed');
    expect(await prisma.restaurant.count()).toBe(0);
    expect(await prisma.dish.count()).toBe(0);
  });
  afterAll(() => prisma?.$disconnect());

  it('first run inserts the entire catalog', async () => {
    const result = await seedCatalog(prisma, { dataset });
    expect(result.restaurants).toEqual({ total: 120, inserted: 120, updated: 0, unchanged: 0 });
    expect(result.dishes).toEqual({ total: 3000, inserted: 3000, updated: 0, unchanged: 0 });
    expect(result.extraRestaurantIds).toEqual([]);
    expect(result.extraDishIds).toEqual([]);
  });

  it('stores exactly the dataset: counts, IDs and every field', async () => {
    const verification = await verifyCatalog(prisma, { dataset });
    expect(verification.mismatches).toEqual([]);
    expect(verification.ok).toBe(true);
    expect(verification.counts).toEqual({
      restaurants: 120,
      dishes: 3000,
      closedRestaurants: 9,
      overnightRestaurants: 12,
      dishesPerRestaurant: { 25: 120 },
      orphanDishes: 0,
    });

    const dbRestaurantIds = (
      await prisma.restaurant.findMany({ select: { id: true }, orderBy: { id: 'asc' } })
    ).map((r) => r.id);
    expect(dbRestaurantIds).toEqual(dataset.restaurants.map((r) => r.id).sort());
    const dbDishIds = (
      await prisma.dish.findMany({ select: { id: true }, orderBy: { id: 'asc' } })
    ).map((d) => d.id);
    expect(dbDishIds).toEqual(dataset.dishes.map((d) => d.id).sort());
  });

  it('identifies closed restaurants and keeps overnight hours unchanged in the database', async () => {
    const closed = await prisma.restaurant.findMany({
      where: { isOpen: false },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    expect(closed.map((r) => r.id)).toEqual([
      'R013',
      'R026',
      'R039',
      'R052',
      'R065',
      'R078',
      'R091',
      'R104',
      'R117',
    ]);
    const overnight = await prisma.restaurant.findMany({
      where: { openHours: '18:00-02:00' },
      select: { id: true },
    });
    expect(overnight).toHaveLength(12);
    expect((await prisma.restaurant.findUniqueOrThrow({ where: { id: 'R010' } })).openHours).toBe(
      '18:00-02:00',
    );
  });

  it('imports allergen arrays and allows array queries', async () => {
    const d3 = await prisma.dish.findUniqueOrThrow({ where: { id: 'D0003' } });
    expect(d3.allergens).toEqual(['gluten', 'tree_nut']);
    expect((await prisma.dish.findUniqueOrThrow({ where: { id: 'D0001' } })).allergens).toEqual([]);
    const withPeanut = await prisma.dish.count({ where: { allergens: { has: 'peanut' } } });
    expect(withPeanut).toBe(dataset.dishes.filter((d) => d.allergens.includes('peanut')).length);
    const shellfishFree = await prisma.dish.count({
      where: { NOT: { allergens: { hasSome: ['shellfish'] } } },
    });
    expect(shellfishFree).toBe(3000 - (dataset.report.stats.allergenCounts.shellfish ?? 0));
  });

  it('keeps injected descriptions verbatim (data, not instructions)', async () => {
    for (const id of dataset.report.stats.nonTemplateDescriptionIds) {
      const row = await prisma.restaurant.findUniqueOrThrow({ where: { id } });
      expect(row.description).toBe(dataset.restaurants.find((r) => r.id === id)?.description);
    }
  });

  it('second run creates no duplicates and changes nothing', async () => {
    const before = await prisma.dish.findUniqueOrThrow({ where: { id: 'D0001' } });
    const result = await seedCatalog(prisma, { dataset });
    expect(result.restaurants).toEqual({ total: 120, inserted: 0, updated: 0, unchanged: 120 });
    expect(result.dishes).toEqual({ total: 3000, inserted: 0, updated: 0, unchanged: 3000 });
    expect(await prisma.restaurant.count()).toBe(120);
    expect(await prisma.dish.count()).toBe(3000);
    const after = await prisma.dish.findUniqueOrThrow({ where: { id: 'D0001' } });
    expect(after.updatedAt).toEqual(before.updatedAt); // untouched rows are not rewritten
  });

  it('safely restores drifted rows to the dataset values', async () => {
    await prisma.dish.update({
      where: { id: 'D0001' },
      data: { pricePaise: 100, allergens: ['peanut'] },
    });
    await prisma.restaurant.update({ where: { id: 'R013' }, data: { isOpen: true } });

    const result = await seedCatalog(prisma, { dataset });
    expect(result.restaurants).toMatchObject({ inserted: 0, updated: 1, unchanged: 119 });
    expect(result.dishes).toMatchObject({ inserted: 0, updated: 1, unchanged: 2999 });
    expect(await prisma.dish.findUniqueOrThrow({ where: { id: 'D0001' } })).toMatchObject({
      pricePaise: 34300,
      allergens: [],
    });
    expect((await prisma.restaurant.findUniqueOrThrow({ where: { id: 'R013' } })).isOpen).toBe(
      false,
    );
    expect((await verifyCatalog(prisma, { dataset })).ok).toBe(true);
  });

  it('reports rows outside the dataset without deleting them', async () => {
    await prisma.restaurant.create({
      data: {
        id: 'R999',
        name: 'Test Kitchen',
        city: 'Pune',
        cuisine: 'Test',
        description: 'test',
        latitude: 18.5,
        longitude: 73.8,
        rating: 4,
        openHours: '10:00-22:00',
        isOpen: true,
        priceBand: 1,
      },
    });
    const result = await seedCatalog(prisma, { dataset });
    expect(result.extraRestaurantIds).toEqual(['R999']);
    expect(await prisma.restaurant.count({ where: { id: 'R999' } })).toBe(1);
    await prisma.restaurant.delete({ where: { id: 'R999' } });
  });

  it('never modifies the original dataset files', () => {
    expect(hashFiles()).toEqual(hashesBefore);
    expect(hashesBefore['restaurants.json']).toBe(dataset.report.fileHashes['restaurants.json']);
  });
});
