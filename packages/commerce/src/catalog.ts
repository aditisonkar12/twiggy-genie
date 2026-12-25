import type { Dish, Restaurant } from '@twiggy/database';
import {
  evaluateAllergens,
  evaluateDiet,
  evaluateDishEligibility,
  normalizeUserAllergens,
  type PolicyDecision,
} from '@twiggy/guardrails';
import {
  type Allergen,
  CitySchema,
  type Diet,
  DietSchema,
  paiseToRupeeString,
} from '@twiggy/shared';
import { z } from 'zod';
import { SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT } from './config.js';
import {
  availabilitySummary,
  type Ctx,
  loadUserContext,
  type Orderability,
  RESTAURANT_ID,
  restaurantOrderability,
  type UserContext,
} from './context.js';
import { fail, type Issue, ok, type Result } from './errors.js';
import { type EtaEstimate, estimateEta } from './geo.js';

/*
 * Catalog text (restaurant name, cuisine, description, dish name) is
 * UNTRUSTED DATA. It is returned verbatim for display and must be passed to a
 * model only via serializeUntrustedData (@twiggy/guardrails). No decision here
 * reads it except the explicit, case-insensitive `query` name filter.
 */

export const SearchFiltersSchema = z
  .object({
    /** Defaults to the user's city. Other cities are shown but are not orderable. */
    city: CitySchema.optional(),
    /** Exact dataset cuisine, case-insensitive (e.g. "south indian"). No fuzzy matching. */
    cuisine: z.string().trim().min(1).max(50).optional(),
    /** Case-insensitive substring of the restaurant name, within the searched city only. */
    query: z.string().trim().min(1).max(80).optional(),
    /** Narrows (never loosens) the profile diet. */
    diet: DietSchema.optional(),
    /** Added to (never replacing) the profile allergens. */
    allergens: z.array(z.string()).max(20).optional(),
    /** A restaurant matches only if it has a matching dish at or below this price. */
    maxPricePaise: z.number().int().positive().optional(),
    maxPriceBand: z.number().int().min(1).max(4).optional(),
    minRating: z.number().min(0).max(5).optional(),
    /** A restaurant matches only if a matching dish can arrive within this many minutes. */
    maxEtaMinutes: z.number().int().positive().max(600).optional(),
    limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).default(SEARCH_DEFAULT_LIMIT),
    offset: z.number().int().min(0).default(0),
  })
  .strict();
export type SearchFilters = z.input<typeof SearchFiltersSchema>;

export interface RestaurantSummary {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  priceBand: number;
  isOpen: boolean;
  openHours: string;
  availability: ReturnType<typeof availabilitySummary>;
  orderable: boolean;
  notOrderableReasons: Issue[];
  matchingDishCount: number;
  lowestMatchingPricePaise: number;
  lowestMatchingPriceRupees: string;
  /** ETA of the fastest matching dish; null when the user has no delivery location. */
  eta: EtaEstimate | null;
  /** Why it matched, built from structured filters only. */
  matchReasons: string[];
}

export interface SearchResult {
  city: string;
  appliedFilters: Record<string, unknown>;
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  restaurants: RestaurantSummary[];
}

interface DishFilter {
  user: UserContext;
  extraDiet?: Diet;
  extraAllergens: Allergen[];
  maxPricePaise?: number;
  maxSpiceLevel?: number;
}

/** Profile restrictions + narrower request filters. Every check must pass. */
function dishEligibility(dish: Dish, f: DishFilter): PolicyDecision {
  const input = {
    id: dish.id,
    vegType: dish.vegType,
    jainFriendly: dish.jainFriendly,
    allergens: dish.allergens,
  };
  const violations = [...evaluateDishEligibility(f.user.profile, input).violations];
  if (f.extraDiet) violations.push(...evaluateDiet(f.extraDiet, input).violations);
  if (f.extraAllergens.length)
    violations.push(...evaluateAllergens(f.extraAllergens, input).violations);
  const unique = violations.filter(
    (v, i) => violations.findIndex((w) => w.code === v.code && w.message === v.message) === i,
  );
  return { allowed: unique.length === 0, violations: unique };
}

function etaFor(
  user: UserContext,
  restaurant: Restaurant,
  prepMinutes: number,
): EtaEstimate | null {
  if (!user.delivery) return null;
  return estimateEta(prepMinutes, restaurant, user.delivery);
}

export async function searchRestaurants(
  ctx: Ctx,
  userId: string,
  rawFilters: SearchFilters = {},
): Promise<Result<SearchResult>> {
  const parsed = SearchFiltersSchema.safeParse(rawFilters);
  if (!parsed.success) {
    return fail('INVALID_FILTERS', 'Invalid search filters.', {
      problems: parsed.error.issues.map((i) => ({
        field: i.path.join('.') || '(root)',
        message: i.message,
      })),
    });
  }
  const filters = parsed.data;
  let extraAllergens: Allergen[] = [];
  if (filters.allergens) {
    const normalized = normalizeUserAllergens(filters.allergens);
    if (!normalized.ok)
      return fail('INVALID_FILTERS', 'Invalid allergen filter.', {}, normalized.violations);
    extraAllergens = normalized.allergens;
  }

  const userResult = await loadUserContext(ctx.prisma, userId);
  if (!userResult.ok) return userResult;
  const user = userResult.data;
  if (filters.maxEtaMinutes !== undefined && !user.delivery) {
    return fail(
      'DELIVERY_LOCATION_UNAVAILABLE',
      'An ETA filter needs a delivery location, and none is known for this user.',
    );
  }

  const city = filters.city ?? user.city;
  const restaurants = await ctx.prisma.restaurant.findMany({
    where: {
      city,
      ...(filters.cuisine ? { cuisine: { equals: filters.cuisine, mode: 'insensitive' } } : {}),
      ...(filters.query ? { name: { contains: filters.query, mode: 'insensitive' } } : {}),
      ...(filters.minRating !== undefined ? { rating: { gte: filters.minRating } } : {}),
      ...(filters.maxPriceBand !== undefined ? { priceBand: { lte: filters.maxPriceBand } } : {}),
    },
    include: { dishes: true },
    orderBy: [{ rating: 'desc' }, { id: 'asc' }],
  });

  const dishFilter: DishFilter = {
    user,
    extraAllergens,
    ...(filters.diet ? { extraDiet: filters.diet } : {}),
    ...(filters.maxPricePaise !== undefined ? { maxPricePaise: filters.maxPricePaise } : {}),
  };
  const summaries: RestaurantSummary[] = [];
  for (const restaurant of restaurants) {
    const matching = restaurant.dishes.filter((dish) => {
      if (filters.maxPricePaise !== undefined && dish.pricePaise > filters.maxPricePaise)
        return false;
      if (!dishEligibility(dish, dishFilter).allowed) return false;
      if (filters.maxEtaMinutes !== undefined) {
        const eta = etaFor(user, restaurant, dish.prepMinutes);
        if (!eta || eta.totalMinutes > filters.maxEtaMinutes) return false;
      }
      return true;
    });
    if (matching.length === 0) continue;
    const fastest = Math.min(...matching.map((d) => d.prepMinutes));
    const cheapest = Math.min(...matching.map((d) => d.pricePaise));
    const orderability = restaurantOrderability(ctx, user, restaurant);
    summaries.push({
      ...restaurantFields(restaurant, orderability),
      matchingDishCount: matching.length,
      lowestMatchingPricePaise: cheapest,
      lowestMatchingPriceRupees: paiseToRupeeString(cheapest),
      eta: etaFor(user, restaurant, fastest),
      matchReasons: matchReasons(filters, user, matching.length, extraAllergens),
    });
  }

  const page = summaries.slice(filters.offset, filters.offset + filters.limit);
  const next = filters.offset + filters.limit;
  const { limit, offset, ...applied } = filters;
  return ok({
    city,
    appliedFilters: {
      ...applied,
      profileDiet: user.profile.diet,
      profileAllergens: user.profile.allergens,
    },
    total: summaries.length,
    offset,
    limit,
    nextOffset: next < summaries.length ? next : null,
    restaurants: page,
  });
}

function matchReasons(
  filters: z.output<typeof SearchFiltersSchema>,
  user: UserContext,
  count: number,
  extraAllergens: Allergen[],
): string[] {
  const avoid = [...new Set([...user.profile.allergens, ...extraAllergens])];
  const reasons = [
    `${count} dish${count === 1 ? '' : 'es'} suit a ${filters.diet ?? user.profile.diet} diet${avoid.length ? ` without ${avoid.join(', ')}` : ''}`,
  ];
  if (filters.cuisine) reasons.push(`cuisine is ${filters.cuisine}`);
  if (filters.maxPricePaise !== undefined)
    reasons.push(`has dishes at or under ₹${paiseToRupeeString(filters.maxPricePaise)}`);
  if (filters.minRating !== undefined) reasons.push(`rated ${filters.minRating} or higher`);
  if (filters.maxPriceBand !== undefined)
    reasons.push(`price band ${filters.maxPriceBand} or lower`);
  if (filters.maxEtaMinutes !== undefined)
    reasons.push(`can arrive within ${filters.maxEtaMinutes} minutes`);
  return reasons;
}

function restaurantFields(restaurant: Restaurant, orderability: Orderability) {
  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    rating: restaurant.rating,
    priceBand: restaurant.priceBand,
    isOpen: restaurant.isOpen,
    openHours: restaurant.openHours,
    availability: availabilitySummary(orderability),
    orderable: orderability.orderable,
    notOrderableReasons: orderability.issues,
  };
}

export const MenuFiltersSchema = z
  .object({
    maxPricePaise: z.number().int().positive().optional(),
    maxSpiceLevel: z.number().int().min(0).max(5).optional(),
    /** Only dishes the user may order (profile diet + allergens). Default false: all dishes, each labelled. */
    onlyEligible: z.boolean().default(false),
  })
  .strict();
export type MenuFilters = z.input<typeof MenuFiltersSchema>;

export interface MenuDish {
  id: string;
  name: string;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  pricePaise: number;
  priceRupees: string;
  prepMinutes: number;
  rating: number;
  eta: EtaEstimate | null;
  /** Whether the authenticated user's profile allows this dish, and why not. */
  eligible: boolean;
  ineligibleReasons: Issue[];
}

export interface RestaurantDetails extends ReturnType<typeof restaurantFields> {
  /** UNTRUSTED: may contain prompt-injection text. Display data only. */
  description: string;
}

export interface Menu {
  restaurant: RestaurantDetails;
  dishes: MenuDish[];
  totalDishes: number;
}

async function loadRestaurant(ctx: Ctx, restaurantId: string) {
  if (typeof restaurantId !== 'string' || !RESTAURANT_ID.test(restaurantId)) return null;
  return ctx.prisma.restaurant.findUnique({
    where: { id: restaurantId },
    include: { dishes: { orderBy: { id: 'asc' } } },
  });
}

/** Restaurant details incl. availability; works for closed restaurants. */
export async function getRestaurant(
  ctx: Ctx,
  userId: string,
  restaurantId: string,
): Promise<Result<RestaurantDetails>> {
  const userResult = await loadUserContext(ctx.prisma, userId);
  if (!userResult.ok) return userResult;
  const restaurant = await loadRestaurant(ctx, restaurantId);
  if (!restaurant)
    return fail('RESTAURANT_NOT_FOUND', `Restaurant ${String(restaurantId)} does not exist.`, {
      restaurantId,
    });
  const orderability = restaurantOrderability(ctx, userResult.data, restaurant);
  return ok({ ...restaurantFields(restaurant, orderability), description: restaurant.description });
}

/** Menu by stable restaurant ID. Browsing works even when the restaurant is closed. */
export async function getMenu(
  ctx: Ctx,
  userId: string,
  restaurantId: string,
  rawFilters: MenuFilters = {},
): Promise<Result<Menu>> {
  const parsed = MenuFiltersSchema.safeParse(rawFilters);
  if (!parsed.success) {
    return fail('INVALID_FILTERS', 'Invalid menu filters.', {
      problems: parsed.error.issues.map((i) => ({
        field: i.path.join('.') || '(root)',
        message: i.message,
      })),
    });
  }
  const filters = parsed.data;
  const userResult = await loadUserContext(ctx.prisma, userId);
  if (!userResult.ok) return userResult;
  const user = userResult.data;
  const restaurant = await loadRestaurant(ctx, restaurantId);
  if (!restaurant)
    return fail('RESTAURANT_NOT_FOUND', `Restaurant ${String(restaurantId)} does not exist.`, {
      restaurantId,
    });

  const orderability = restaurantOrderability(ctx, user, restaurant);
  const dishes = restaurant.dishes
    .filter((d) => filters.maxPricePaise === undefined || d.pricePaise <= filters.maxPricePaise)
    .filter((d) => filters.maxSpiceLevel === undefined || d.spiceLevel <= filters.maxSpiceLevel)
    .map((d): MenuDish => {
      const decision = dishEligibility(d, { user, extraAllergens: [] });
      return {
        id: d.id,
        name: d.name,
        vegType: d.vegType,
        jainFriendly: d.jainFriendly,
        spiceLevel: d.spiceLevel,
        allergens: d.allergens,
        pricePaise: d.pricePaise,
        priceRupees: paiseToRupeeString(d.pricePaise),
        prepMinutes: d.prepMinutes,
        rating: d.rating,
        eta: etaFor(user, restaurant, d.prepMinutes),
        eligible: decision.allowed,
        ineligibleReasons: decision.violations,
      };
    })
    .filter((d) => !filters.onlyEligible || d.eligible);

  return ok({
    restaurant: {
      ...restaurantFields(restaurant, orderability),
      description: restaurant.description,
    },
    dishes,
    totalDishes: restaurant.dishes.length,
  });
}
