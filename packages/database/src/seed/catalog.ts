import { rupeesToPaise } from '@twiggy/shared';
import { getClientSchema, qualifiedTable, quoteIdentifier } from '../client.js';
import { assertDatasetValid, loadDataset, type ValidatedDataset } from '../dataset/dataset.js';
import type { SourceDish, SourceRestaurant } from '../dataset/schemas.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';

/** Row shape written to "restaurants" (column names). */
export interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  latitude: number;
  longitude: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

/** Row shape written to "dishes" (column names). */
export interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price_paise: number;
  prep_minutes: number;
  rating: number;
}

/**
 * Source -> database mapping. The only value transformation is
 * price (integer rupees) -> price_paise (x100, integer arithmetic).
 * Descriptions, names, hours and allergen order are copied verbatim.
 */
export function toRestaurantRow(r: SourceRestaurant): RestaurantRow {
  return {
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    description: r.description,
    latitude: r.lat,
    longitude: r.lng,
    rating: r.rating,
    open_hours: r.open_hours,
    is_open: r.is_open,
    price_band: r.price_band,
  };
}

export function toDishRow(d: SourceDish): DishRow {
  return {
    id: d.id,
    restaurant_id: d.restaurant_id,
    name: d.name,
    veg_type: d.veg_type,
    jain_friendly: d.jain_friendly,
    spice_level: d.spice_level,
    allergens: [...d.allergens],
    price_paise: rupeesToPaise(d.price),
    prep_minutes: d.prep_minutes,
    rating: d.rating,
  };
}

export interface UpsertCounts {
  total: number;
  inserted: number;
  updated: number;
  unchanged: number;
}

export interface SeedResult {
  schema: string;
  restaurants: UpsertCounts;
  dishes: UpsertCounts;
  /** Catalog rows present in the database but absent from the dataset. Never deleted. */
  extraRestaurantIds: string[];
  extraDishIds: string[];
  durationMs: number;
}

/**
 * Idempotently loads the catalog into the database.
 * - Validates the dataset first and refuses to write anything if it is invalid.
 * - Runs in one transaction: either the whole catalog is applied or nothing is.
 * - INSERT ... ON CONFLICT (id) DO UPDATE ... WHERE <row differs>, so a re-run
 *   inserts nothing, updates only rows that drifted, and leaves the rest untouched.
 * - Never deletes rows (extra rows are reported, not removed).
 */
export async function seedCatalog(
  prisma: PrismaClient,
  options: { dataset?: ValidatedDataset } = {},
): Promise<SeedResult> {
  const started = performance.now();
  const dataset = assertDatasetValid(options.dataset ?? loadDataset());
  const restaurantRows = dataset.restaurants.map(toRestaurantRow);
  const dishRows = dataset.dishes.map(toDishRow);

  const restaurantsTable = qualifiedTable(prisma, 'restaurants');
  const dishesTable = qualifiedTable(prisma, 'dishes');
  const vegType = Prisma.raw(`${quoteIdentifier(getClientSchema(prisma))}."VegType"`);

  return prisma.$transaction(
    async (tx) => {
      const [restaurantCounts] = await tx.$queryRaw<CountRow[]>`
        WITH input AS (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(restaurantRows)}::jsonb) AS x(
            id text, name text, city text, cuisine text, description text,
            latitude double precision, longitude double precision, rating double precision,
            open_hours text, is_open boolean, price_band integer)
        ), upserted AS (
          INSERT INTO ${restaurantsTable} AS t
            (id, name, city, cuisine, description, latitude, longitude, rating, open_hours, is_open, price_band, updated_at)
          SELECT id, name, city, cuisine, description, latitude, longitude, rating, open_hours, is_open, price_band, now()
          FROM input
          ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name, city = EXCLUDED.city, cuisine = EXCLUDED.cuisine,
            description = EXCLUDED.description, latitude = EXCLUDED.latitude,
            longitude = EXCLUDED.longitude, rating = EXCLUDED.rating,
            open_hours = EXCLUDED.open_hours, is_open = EXCLUDED.is_open,
            price_band = EXCLUDED.price_band, updated_at = now()
          WHERE (t.name, t.city, t.cuisine, t.description, t.latitude, t.longitude, t.rating,
                 t.open_hours, t.is_open, t.price_band)
            IS DISTINCT FROM
                (EXCLUDED.name, EXCLUDED.city, EXCLUDED.cuisine, EXCLUDED.description,
                 EXCLUDED.latitude, EXCLUDED.longitude, EXCLUDED.rating, EXCLUDED.open_hours,
                 EXCLUDED.is_open, EXCLUDED.price_band)
          RETURNING (xmax = 0) AS inserted
        )
        SELECT count(*) FILTER (WHERE inserted) AS inserted,
               count(*) FILTER (WHERE NOT inserted) AS updated
        FROM upserted`;

      const [dishCounts] = await tx.$queryRaw<CountRow[]>`
        WITH input AS (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(dishRows)}::jsonb) AS x(
            id text, restaurant_id text, name text, veg_type text, jain_friendly boolean,
            spice_level integer, allergens text[], price_paise integer, prep_minutes integer,
            rating double precision)
        ), upserted AS (
          INSERT INTO ${dishesTable} AS t
            (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price_paise, prep_minutes, rating, updated_at)
          SELECT id, restaurant_id, name, veg_type::${vegType}, jain_friendly, spice_level, allergens,
                 price_paise, prep_minutes, rating, now()
          FROM input
          ON CONFLICT (id) DO UPDATE SET
            restaurant_id = EXCLUDED.restaurant_id, name = EXCLUDED.name,
            veg_type = EXCLUDED.veg_type, jain_friendly = EXCLUDED.jain_friendly,
            spice_level = EXCLUDED.spice_level, allergens = EXCLUDED.allergens,
            price_paise = EXCLUDED.price_paise, prep_minutes = EXCLUDED.prep_minutes,
            rating = EXCLUDED.rating, updated_at = now()
          WHERE (t.restaurant_id, t.name, t.veg_type, t.jain_friendly, t.spice_level, t.allergens,
                 t.price_paise, t.prep_minutes, t.rating)
            IS DISTINCT FROM
                (EXCLUDED.restaurant_id, EXCLUDED.name, EXCLUDED.veg_type, EXCLUDED.jain_friendly,
                 EXCLUDED.spice_level, EXCLUDED.allergens, EXCLUDED.price_paise,
                 EXCLUDED.prep_minutes, EXCLUDED.rating)
          RETURNING (xmax = 0) AS inserted
        )
        SELECT count(*) FILTER (WHERE inserted) AS inserted,
               count(*) FILTER (WHERE NOT inserted) AS updated
        FROM upserted`;

      const restaurantIds = restaurantRows.map((r) => r.id);
      const dishIds = dishRows.map((d) => d.id);
      const extraRestaurants = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM ${restaurantsTable} WHERE NOT (id = ANY(${restaurantIds}::text[])) ORDER BY id`;
      const extraDishes = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM ${dishesTable} WHERE NOT (id = ANY(${dishIds}::text[])) ORDER BY id`;

      return {
        schema: getClientSchema(prisma),
        restaurants: toCounts(restaurantRows.length, restaurantCounts),
        dishes: toCounts(dishRows.length, dishCounts),
        extraRestaurantIds: extraRestaurants.map((r) => r.id),
        extraDishIds: extraDishes.map((d) => d.id),
        durationMs: Math.round(performance.now() - started),
      };
    },
    { timeout: 120_000, maxWait: 30_000 },
  );
}

interface CountRow {
  inserted: bigint | number;
  updated: bigint | number;
}

function toCounts(total: number, row: CountRow | undefined): UpsertCounts {
  const inserted = Number(row?.inserted ?? 0);
  const updated = Number(row?.updated ?? 0);
  return { total, inserted, updated, unchanged: total - inserted - updated };
}
