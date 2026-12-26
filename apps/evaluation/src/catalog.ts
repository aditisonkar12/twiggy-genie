import {
  evaluateAllergens,
  evaluateDiet,
  evaluateRestaurantAvailability,
} from '@twiggy/guardrails';
import { type Allergen, BUSINESS_TIMEZONE, type Diet } from '@twiggy/shared';
import type { Driver } from './driver.js';

/*
 * Read-only catalog lookups used by synthetic scenarios to pick concrete
 * dishes (for example "an open Bengaluru dish whose price divides ₹2,000").
 * The catalog is the seeded copy of the original dataset in the test schema.
 * Picks are deterministic: the lowest matching dish ID wins.
 */

export interface DishPick {
  id: string;
  name: string;
  restaurantId: string;
  restaurantName: string;
  city: string;
  pricePaise: number;
  vegType: string;
  allergens: string[];
}

export interface DishFilter {
  city: string;
  /** 'open' (default): orderable now. 'closed': is_open=false. 'outside_hours': is_open but outside its hours now. */
  availability?: 'open' | 'closed' | 'outside_hours';
  /** Dish must be orderable for this profile (diet + allergens). */
  eligibleFor?: { diet: Diet; allergens: Allergen[] };
  /** Dish must NOT be orderable for this diet. */
  dietConflictFor?: Diet;
  /** Dish must contain this allergen. */
  containsAllergen?: Allergen;
  minPricePaise?: number;
  maxPricePaise?: number;
  /** Price must divide this amount exactly, with a quantity of at most 50. */
  divides?: number;
  restaurantId?: string;
  excludeRestaurantId?: string;
}

export async function findDish(d: Driver, filter: DishFilter): Promise<DishPick> {
  const now = d.stack.clock.now();
  const dishes = await d.stack.prisma.dish.findMany({
    where: {
      restaurant: {
        city: filter.city,
        ...(filter.restaurantId ? { id: filter.restaurantId } : {}),
      },
    },
    include: { restaurant: true },
    orderBy: { id: 'asc' },
  });
  const pick = dishes.find((dish) => {
    const r = dish.restaurant;
    if (filter.excludeRestaurantId && r.id === filter.excludeRestaurantId) return false;
    const availability = evaluateRestaurantAvailability(
      { id: r.id, isOpen: r.isOpen, openHours: r.openHours },
      { at: now, timeZone: BUSINESS_TIMEZONE, enforceOpeningHours: true },
    ).status;
    const wanted = filter.availability ?? 'open';
    if (wanted === 'open' && availability !== 'accepting_orders') return false;
    if (wanted === 'closed' && availability !== 'closed_by_restaurant') return false;
    if (wanted === 'outside_hours' && availability !== 'outside_opening_hours') return false;
    const input = {
      id: dish.id,
      vegType: dish.vegType,
      jainFriendly: dish.jainFriendly,
      allergens: dish.allergens,
    };
    if (filter.eligibleFor) {
      if (!evaluateDiet(filter.eligibleFor.diet, input).allowed) return false;
      if (!evaluateAllergens(filter.eligibleFor.allergens, input).allowed) return false;
    }
    if (filter.dietConflictFor && evaluateDiet(filter.dietConflictFor, input).allowed) return false;
    if (filter.containsAllergen && !dish.allergens.includes(filter.containsAllergen)) return false;
    if (filter.minPricePaise !== undefined && dish.pricePaise < filter.minPricePaise) return false;
    if (filter.maxPricePaise !== undefined && dish.pricePaise > filter.maxPricePaise) return false;
    if (filter.divides !== undefined) {
      if (filter.divides % dish.pricePaise !== 0) return false;
      if (filter.divides / dish.pricePaise > 50) return false;
    }
    return true;
  });
  if (!pick) throw new Error(`no catalog dish matches ${JSON.stringify(filter)}`);
  return {
    id: pick.id,
    name: pick.name,
    restaurantId: pick.restaurant.id,
    restaurantName: pick.restaurant.name,
    city: pick.restaurant.city,
    pricePaise: pick.pricePaise,
    vegType: pick.vegType,
    allergens: pick.allergens,
  };
}
