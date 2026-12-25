import { loadDataset, type ValidatedDataset } from '../dataset/dataset.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { type DishRow, type RestaurantRow, toDishRow, toRestaurantRow } from './catalog.js';

export interface CatalogVerification {
  ok: boolean;
  counts: {
    restaurants: number;
    dishes: number;
    closedRestaurants: number;
    overnightRestaurants: number;
    dishesPerRestaurant: Record<string, number>;
    orphanDishes: number;
  };
  missingRestaurantIds: string[];
  missingDishIds: string[];
  extraRestaurantIds: string[];
  extraDishIds: string[];
  /** Field-level differences between the database and the dataset (capped at 100). */
  mismatches: string[];
}

/**
 * Reads the whole catalog back from the database and compares every field of
 * every row with the original dataset. Independent of the seed's own counters.
 */
export async function verifyCatalog(
  prisma: PrismaClient,
  options: { dataset?: ValidatedDataset } = {},
): Promise<CatalogVerification> {
  const dataset = options.dataset ?? loadDataset();
  const expectedRestaurants = new Map(dataset.restaurants.map((r) => [r.id, toRestaurantRow(r)]));
  const expectedDishes = new Map(dataset.dishes.map((d) => [d.id, toDishRow(d)]));

  const [restaurants, dishes] = await Promise.all([
    prisma.restaurant.findMany({ orderBy: { id: 'asc' } }),
    prisma.dish.findMany({ orderBy: { id: 'asc' } }),
  ]);

  const mismatches: string[] = [];
  const note = (message: string) => {
    if (mismatches.length < 100) mismatches.push(message);
  };

  const actualRestaurants = new Map<string, RestaurantRow>(
    restaurants.map((r) => [
      r.id,
      {
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description,
        latitude: r.latitude,
        longitude: r.longitude,
        rating: r.rating,
        open_hours: r.openHours,
        is_open: r.isOpen,
        price_band: r.priceBand,
      },
    ]),
  );
  const actualDishes = new Map<string, DishRow>(
    dishes.map((d) => [
      d.id,
      {
        id: d.id,
        restaurant_id: d.restaurantId,
        name: d.name,
        veg_type: d.vegType,
        jain_friendly: d.jainFriendly,
        spice_level: d.spiceLevel,
        allergens: d.allergens,
        price_paise: d.pricePaise,
        prep_minutes: d.prepMinutes,
        rating: d.rating,
      },
    ]),
  );

  compareMaps('restaurant', expectedRestaurants, actualRestaurants, note);
  compareMaps('dish', expectedDishes, actualDishes, note);

  const restaurantIds = new Set(restaurants.map((r) => r.id));
  const perRestaurant = new Map<string, number>([...restaurantIds].map((id) => [id, 0]));
  let orphanDishes = 0;
  for (const d of dishes) {
    if (perRestaurant.has(d.restaurantId)) {
      perRestaurant.set(d.restaurantId, (perRestaurant.get(d.restaurantId) ?? 0) + 1);
    } else {
      orphanDishes++;
    }
  }
  const dishesPerRestaurant: Record<string, number> = {};
  for (const n of perRestaurant.values())
    dishesPerRestaurant[n] = (dishesPerRestaurant[n] ?? 0) + 1;

  const missingRestaurantIds = [...expectedRestaurants.keys()].filter(
    (id) => !actualRestaurants.has(id),
  );
  const missingDishIds = [...expectedDishes.keys()].filter((id) => !actualDishes.has(id));
  const extraRestaurantIds = [...actualRestaurants.keys()].filter(
    (id) => !expectedRestaurants.has(id),
  );
  const extraDishIds = [...actualDishes.keys()].filter((id) => !expectedDishes.has(id));

  return {
    ok:
      mismatches.length === 0 &&
      missingRestaurantIds.length === 0 &&
      missingDishIds.length === 0 &&
      orphanDishes === 0,
    counts: {
      restaurants: restaurants.length,
      dishes: dishes.length,
      closedRestaurants: restaurants.filter((r) => !r.isOpen).length,
      overnightRestaurants: restaurants.filter((r) => {
        const [open = '', close = ''] = r.openHours.split('-');
        return close <= open;
      }).length,
      dishesPerRestaurant,
      orphanDishes,
    },
    missingRestaurantIds,
    missingDishIds,
    extraRestaurantIds,
    extraDishIds,
    mismatches,
  };
}

function compareMaps<T extends object>(
  label: string,
  expected: Map<string, T>,
  actual: Map<string, T>,
  note: (message: string) => void,
): void {
  for (const [id, want] of expected) {
    const got = actual.get(id);
    if (!got) continue;
    for (const [key, value] of Object.entries(want)) {
      const actualValue = (got as Record<string, unknown>)[key];
      if (JSON.stringify(actualValue) !== JSON.stringify(value)) {
        note(`${label} ${id}.${key}: database differs from dataset`);
      }
    }
  }
}
