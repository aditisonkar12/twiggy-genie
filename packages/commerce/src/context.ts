import { type Prisma, type PrismaClient, qualifiedTable } from '@twiggy/database';
import {
  evaluateRestaurantAvailability,
  type PolicyProfile,
  parsePolicyProfile,
  type RestaurantAvailability,
} from '@twiggy/guardrails';
import { CitySchema } from '@twiggy/shared';
import { z } from 'zod';
import type { CommerceConfig } from './config.js';
import { fail, type Issue, issue, ok, type Result } from './errors.js';
import { CITY_REFERENCE_POINTS } from './geo.js';

export interface CommerceDeps {
  prisma: PrismaClient;
  config: CommerceConfig;
  /** Clock. Injected so tests and the simulator are deterministic. Defaults to real time. */
  now?: () => Date;
}

/** Schema-qualified tables for raw row-locking SQL (raw SQL is not auto-qualified). */
export interface Tables {
  carts: Prisma.Sql;
  confirmations: Prisma.Sql;
  orders: Prisma.Sql;
}

export interface Ctx {
  prisma: PrismaClient;
  config: CommerceConfig;
  now: () => Date;
  t: Tables;
}

export type Db = PrismaClient | Prisma.TransactionClient;

export function createCtx(deps: CommerceDeps): Ctx {
  return {
    prisma: deps.prisma,
    config: deps.config,
    now: deps.now ?? (() => new Date()),
    t: {
      carts: qualifiedTable(deps.prisma, 'carts'),
      confirmations: qualifiedTable(deps.prisma, 'order_confirmations'),
      orders: qualifiedTable(deps.prisma, 'orders'),
    },
  };
}

/** Interactive transaction settings for remote (Neon) latency. READ COMMITTED + explicit row locks. */
export const TX_OPTIONS = { timeout: 30_000, maxWait: 15_000 } as const;

export const UuidSchema = z.uuid();
export const RESTAURANT_ID = /^R\d{3,}$/;
export const DISH_ID = /^D\d{4,}$/;

export interface DeliveryPoint {
  kind: 'saved_address' | 'city_reference';
  addressId: string | null;
  label: string;
  addressText: string | null;
  city: string;
  latitude: number;
  longitude: number;
}

/** The authenticated user as every service sees them. */
export interface UserContext {
  id: string;
  city: string;
  budgetPaise: number | null;
  profile: PolicyProfile;
  /** null when the user has no saved address and their city has no reference point. */
  delivery: DeliveryPoint | null;
}

/**
 * Loads the authenticated user. `userId` must come from the caller's
 * authentication layer, never from request data. The profile is re-validated
 * with the guardrails so a corrupt stored profile fails closed.
 */
export async function loadUserContext(db: Db, userId: string): Promise<Result<UserContext>> {
  if (!UuidSchema.safeParse(userId).success) {
    return fail('USER_NOT_FOUND', 'The authenticated user does not exist.');
  }
  const user = await db.user.findUnique({
    where: { id: userId },
    include: { addresses: { where: { isDefault: true }, take: 1 } },
  });
  if (!user) return fail('USER_NOT_FOUND', 'The authenticated user does not exist.');

  const parsed = parsePolicyProfile({ diet: user.diet, allergens: user.allergens });
  if (!parsed.ok) {
    return fail(
      'USER_PROFILE_INVALID',
      'The user profile has invalid diet or allergen settings.',
      {},
      parsed.violations,
    );
  }

  const address = user.addresses[0];
  const city = CitySchema.safeParse(user.city);
  let delivery: DeliveryPoint | null = null;
  if (address) {
    delivery = {
      kind: 'saved_address',
      addressId: address.id,
      label: address.label,
      addressText: address.addressText,
      city: user.city,
      latitude: address.latitude,
      longitude: address.longitude,
    };
  } else if (city.success) {
    const point = CITY_REFERENCE_POINTS[city.data];
    delivery = {
      kind: 'city_reference',
      addressId: null,
      label: `${city.data} city reference point`,
      addressText: null,
      city: city.data,
      ...point,
    };
  }
  return ok({
    id: user.id,
    city: user.city,
    budgetPaise: user.defaultBudgetPaise,
    profile: parsed.profile,
    delivery,
  });
}

export interface RestaurantLike {
  id: string;
  city: string;
  isOpen: boolean;
  openHours: string;
}

export interface Orderability {
  /** True only when the user may order from this restaurant right now. */
  orderable: boolean;
  availability: RestaurantAvailability;
  /** Every reason it is not orderable (city, closed, hours). Empty when orderable. */
  issues: Issue[];
}

/** Order eligibility = same city as the user AND the restaurant accepts orders now. */
export function restaurantOrderability(
  ctx: Ctx,
  user: UserContext,
  restaurant: RestaurantLike,
): Orderability {
  const availability = evaluateRestaurantAvailability(
    { id: restaurant.id, isOpen: restaurant.isOpen, openHours: restaurant.openHours },
    {
      at: ctx.now(),
      timeZone: ctx.config.timeZone,
      enforceOpeningHours: ctx.config.enforceOpeningHours,
    },
  );
  const issues: Issue[] = [];
  if (restaurant.city !== user.city) {
    issues.push(
      issue(
        'CITY_MISMATCH',
        `Restaurant ${restaurant.id} is in ${restaurant.city}; orders can only be placed in ${user.city}.`,
        {
          restaurantId: restaurant.id,
          restaurantCity: restaurant.city,
          userCity: user.city,
        },
      ),
    );
  }
  issues.push(...availability.violations);
  return { orderable: issues.length === 0, availability, issues };
}

export function availabilitySummary(o: Orderability) {
  return {
    status: o.availability.status,
    acceptingOrders: o.availability.allowed,
    localTime: o.availability.localTime,
    timeZone: o.availability.timeZone,
  };
}
