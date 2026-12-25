// Test-only helper: reads the ORIGINAL dataset files read-only (never written).
import { readFileSync } from 'node:fs';
import type { DishPolicyInput } from '../dish.js';
import type { RestaurantPolicyInput } from '../hours.js';

const sourceDir = new URL('../../../../data/source/', import.meta.url);
const read = <T>(file: string): T =>
  JSON.parse(readFileSync(new URL(file, sourceDir), 'utf8')) as T;

export interface DatasetRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  is_open: boolean;
  open_hours: string;
}
export interface DatasetDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  allergens: string[];
  price: number;
}
export interface DatasetIntent {
  id: number;
  profile: { diet: string; allergens: string[]; city: string; budget?: number };
  text: string;
}

export const restaurants = read<DatasetRestaurant[]>('restaurants.json');
export const dishes = read<DatasetDish[]>('dishes.json');
export const intents = read<DatasetIntent[]>('intents.json');

export const dishById = (id: string): DatasetDish => {
  const dish = dishes.find((d) => d.id === id);
  if (!dish) throw new Error(`dataset has no dish ${id}`);
  return dish;
};
export const restaurantById = (id: string): DatasetRestaurant => {
  const r = restaurants.find((x) => x.id === id);
  if (!r) throw new Error(`dataset has no restaurant ${id}`);
  return r;
};

/** Dataset (snake_case) -> policy input (camelCase, same shape as the Prisma models). */
export const toDishInput = (d: DatasetDish): DishPolicyInput => ({
  id: d.id,
  vegType: d.veg_type,
  jainFriendly: d.jain_friendly,
  allergens: d.allergens,
});
export const toRestaurantInput = (r: DatasetRestaurant): RestaurantPolicyInput => ({
  id: r.id,
  isOpen: r.is_open,
  openHours: r.open_hours,
});

/** An instant given as an IST wall-clock time, e.g. ist('23:30'). */
export const ist = (hhmm: string, date = '2026-12-25'): Date =>
  new Date(`${date}T${hhmm}:00+05:30`);
