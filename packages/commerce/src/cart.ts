import { randomUUID } from 'node:crypto';
import type { Cart, CartItem, Dish, Prisma, Restaurant } from '@twiggy/database';
import {
  calculateOrderTotals,
  evaluateDishEligibility,
  evaluateHighValueApproval,
  evaluateUserBudget,
  type HighValueEvaluation,
  MAX_QUANTITY_PER_LINE,
  REASON_CODES,
  type UserBudgetEvaluation,
} from '@twiggy/guardrails';
import { paiseToRupeeString } from '@twiggy/shared';
import { z } from 'zod';
import {
  availabilitySummary,
  type Ctx,
  DISH_ID,
  loadUserContext,
  RESTAURANT_ID,
  restaurantOrderability,
  TX_OPTIONS,
  type UserContext,
  UuidSchema,
} from './context.js';
import { fail, failFromViolations, type Issue, issue, ok, type Result } from './errors.js';

/*
 * Quantity semantics (explicit, never inferred):
 * - addItem          INCREMENTS the line by `quantity` (creates it if absent).
 * - setItemQuantity  SETS the line to exactly `quantity`.
 * - removeItem       deletes the line.
 * Every resulting line quantity must be an integer from 1 to 50
 * (MAX_QUANTITY_PER_LINE); anything else is QUANTITY_INVALID and nothing changes.
 *
 * Single restaurant per cart: adding a dish from another restaurant returns
 * CART_RESTAURANT_CONFLICT and leaves the cart untouched. Only the explicit
 * clearCart / switchRestaurant operations discard items.
 */

type CartWithItems = Cart & {
  restaurant: Restaurant | null;
  items: (CartItem & { dish: Dish & { restaurant: Restaurant } })[];
};
type Tx = Prisma.TransactionClient;

export interface CartLine {
  itemId: string;
  dishId: string;
  name: string;
  restaurantId: string;
  quantity: number;
  vegType: string;
  jainFriendly: boolean;
  allergens: string[];
  /** Current price from the database. */
  unitPricePaise: number;
  unitPriceRupees: string;
  /** Price recorded when the line was last added/changed. */
  snapshotUnitPricePaise: number;
  priceChanged: boolean;
  lineTotalPaise: number;
  lineTotalRupees: string;
  eligible: boolean;
  issues: Issue[];
}

export interface CartView {
  cartId: string;
  version: number;
  restaurant: {
    id: string;
    name: string;
    city: string;
    isOpen: boolean;
    orderable: boolean;
    availability: ReturnType<typeof availabilitySummary>;
  } | null;
  items: CartLine[];
  itemCount: number;
  subtotalPaise: number;
  deliveryFeePaise: number;
  totalPaise: number;
  subtotalRupees: string;
  deliveryFeeRupees: string;
  totalRupees: string;
  /** Projected against the user's own budget (soft limit). */
  budget: UserBudgetEvaluation;
  /** Projected against the hard ₹2,000 approval threshold. */
  highValue: HighValueEvaluation;
  /** False if the cart is empty or anything in it currently fails a policy. */
  valid: boolean;
  /** Cart-level problems (restaurant closed, city mismatch, invalid lines). */
  issues: Issue[];
}

export const ItemRefSchema = z.union([
  z.object({ dishId: z.string(), itemId: z.undefined().optional() }).strict(),
  z.object({ itemId: z.string(), dishId: z.undefined().optional() }).strict(),
]);
export type ItemRef = { dishId: string } | { itemId: string };

export interface AddItemInput {
  dishId: string;
  quantity?: number;
  /** Optional: the restaurant the caller believes the dish belongs to (verified). */
  restaurantId?: string;
}

export function quantityIssue(
  quantity: unknown,
  context: Record<string, unknown> = {},
): Issue | null {
  if (
    typeof quantity === 'number' &&
    Number.isSafeInteger(quantity) &&
    quantity >= 1 &&
    quantity <= MAX_QUANTITY_PER_LINE
  ) {
    return null;
  }
  return issue(
    REASON_CODES.QUANTITY_INVALID,
    `Quantity must be a whole number from 1 to ${MAX_QUANTITY_PER_LINE}.`,
    {
      received: typeof quantity === 'number' ? quantity : typeof quantity,
      min: 1,
      max: MAX_QUANTITY_PER_LINE,
      ...context,
    },
  );
}

/** Creates the user's cart if needed (race-safe) and locks it for this transaction. */
export async function lockCart(ctx: Ctx, tx: Tx, userId: string): Promise<CartWithItems> {
  await tx.$executeRaw`
    INSERT INTO ${ctx.t.carts} (id, user_id, version, created_at, updated_at)
    VALUES (${randomUUID()}::uuid, ${userId}::uuid, 0, now(), now())
    ON CONFLICT (user_id) DO NOTHING`;
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM ${ctx.t.carts} WHERE user_id = ${userId}::uuid FOR UPDATE`;
  if (!row) throw new Error('cart lock failed');
  return loadCart(tx, row.id);
}

async function loadCart(tx: Tx, cartId: string): Promise<CartWithItems> {
  return tx.cart.findUniqueOrThrow({
    where: { id: cartId },
    include: {
      restaurant: true,
      items: {
        include: { dish: { include: { restaurant: true } } },
        orderBy: { createdAt: 'asc' },
      },
    },
  });
}

/** Re-validates every line and the restaurant against current data and policies. */
export function buildCartView(ctx: Ctx, user: UserContext, cart: CartWithItems): CartView {
  const issues: Issue[] = [];
  const lines: CartLine[] = cart.items.map((item) => {
    const dish = item.dish;
    const decision = evaluateDishEligibility(user.profile, {
      id: dish.id,
      vegType: dish.vegType,
      jainFriendly: dish.jainFriendly,
      allergens: dish.allergens,
    });
    const lineIssues: Issue[] = [...decision.violations];
    if (dish.restaurantId !== cart.restaurantId) {
      lineIssues.push(
        issue('CART_RESTAURANT_CONFLICT', `Dish ${dish.id} is not from the cart's restaurant.`, {
          dishId: dish.id,
        }),
      );
    }
    const qty = quantityIssue(item.quantity, { dishId: dish.id });
    if (qty) lineIssues.push(qty);
    return {
      itemId: item.id,
      dishId: dish.id,
      name: dish.name,
      restaurantId: dish.restaurantId,
      quantity: item.quantity,
      vegType: dish.vegType,
      jainFriendly: dish.jainFriendly,
      allergens: dish.allergens,
      unitPricePaise: dish.pricePaise,
      unitPriceRupees: paiseToRupeeString(dish.pricePaise),
      snapshotUnitPricePaise: item.unitPriceSnapshotPaise,
      priceChanged: item.unitPriceSnapshotPaise !== dish.pricePaise,
      lineTotalPaise: dish.pricePaise * item.quantity,
      lineTotalRupees: paiseToRupeeString(dish.pricePaise * item.quantity),
      eligible: lineIssues.length === 0,
      issues: lineIssues,
    };
  });
  for (const line of lines) {
    if (!line.eligible) {
      issues.push(
        issue(
          'VALIDATION_ERROR',
          `Cart line ${line.dishId} no longer passes your restrictions or limits.`,
          {
            dishId: line.dishId,
            codes: line.issues.map((i) => i.code),
          },
        ),
      );
    }
  }

  let restaurant: CartView['restaurant'] = null;
  if (cart.restaurant && lines.length > 0) {
    const orderability = restaurantOrderability(ctx, user, cart.restaurant);
    issues.push(...orderability.issues);
    restaurant = {
      id: cart.restaurant.id,
      name: cart.restaurant.name,
      city: cart.restaurant.city,
      isOpen: cart.restaurant.isOpen,
      orderable: orderability.orderable,
      availability: availabilitySummary(orderability),
    };
  }

  const fee = lines.length > 0 ? ctx.config.deliveryFeePaise : 0;
  const totals = calculateOrderTotals(
    lines.map((l) => ({ id: l.dishId, unitPricePaise: l.unitPricePaise, quantity: l.quantity })),
    fee,
  );
  const subtotal = totals.ok
    ? totals.subtotalPaise
    : lines.reduce((s, l) => s + l.lineTotalPaise, 0);
  const total = totals.ok ? totals.totalPaise : subtotal + fee;
  return {
    cartId: cart.id,
    version: cart.version,
    restaurant,
    items: lines,
    itemCount: lines.reduce((s, l) => s + l.quantity, 0),
    subtotalPaise: subtotal,
    deliveryFeePaise: fee,
    totalPaise: total,
    subtotalRupees: paiseToRupeeString(subtotal),
    deliveryFeeRupees: paiseToRupeeString(fee),
    totalRupees: paiseToRupeeString(total),
    budget: evaluateUserBudget(total, user.budgetPaise),
    highValue: evaluateHighValueApproval(total),
    valid: lines.length > 0 && issues.length === 0,
    issues,
  };
}

/** Every reason this user may not order this dish right now (city, availability, diet, allergens). */
function dishIssues(ctx: Ctx, user: UserContext, dish: Dish & { restaurant: Restaurant }): Issue[] {
  const orderability = restaurantOrderability(ctx, user, dish.restaurant);
  const decision = evaluateDishEligibility(user.profile, {
    id: dish.id,
    vegType: dish.vegType,
    jainFriendly: dish.jainFriendly,
    allergens: dish.allergens,
  });
  return [...orderability.issues, ...decision.violations];
}

/** Records a cart mutation: bumps the version and invalidates outstanding confirmations. */
async function markCartChanged(
  ctx: Ctx,
  tx: Tx,
  cartId: string,
  restaurantId: string | null,
): Promise<void> {
  await tx.cart.update({
    where: { id: cartId },
    data: { version: { increment: 1 }, restaurantId },
  });
  await tx.orderConfirmation.updateMany({
    where: { cartId, consumedAt: null, invalidatedAt: null },
    data: { invalidatedAt: ctx.now() },
  });
}

async function inUserTx<T>(
  ctx: Ctx,
  userId: string,
  work: (tx: Tx, user: UserContext, cart: CartWithItems) => Promise<Result<T>>,
): Promise<Result<T>> {
  return ctx.prisma.$transaction(async (tx) => {
    const userResult = await loadUserContext(tx, userId);
    if (!userResult.ok) return userResult;
    const cart = await lockCart(ctx, tx, userId);
    return work(tx, userResult.data, cart);
  }, TX_OPTIONS);
}

async function finish(
  ctx: Ctx,
  tx: Tx,
  user: UserContext,
  cartId: string,
): Promise<Result<CartView>> {
  return ok(buildCartView(ctx, user, await loadCart(tx, cartId)));
}

async function loadDish(tx: Tx, dishId: unknown) {
  if (typeof dishId !== 'string' || !DISH_ID.test(dishId)) return null;
  return tx.dish.findUnique({ where: { id: dishId }, include: { restaurant: true } });
}

/** View (and create, if needed) the authenticated user's cart, fully re-validated. */
export async function viewCart(ctx: Ctx, userId: string): Promise<Result<CartView>> {
  return inUserTx(ctx, userId, async (_tx, user, cart) => ok(buildCartView(ctx, user, cart)));
}

async function addOrReplace(
  ctx: Ctx,
  userId: string,
  input: AddItemInput,
  replace: boolean,
): Promise<Result<CartView>> {
  const quantity = input.quantity ?? 1;
  const qty = quantityIssue(quantity);
  if (qty) return failFromViolations([qty], qty.message);
  if (input.restaurantId !== undefined && !RESTAURANT_ID.test(String(input.restaurantId))) {
    return fail('RESTAURANT_NOT_FOUND', `Restaurant ${String(input.restaurantId)} does not exist.`);
  }

  return inUserTx(ctx, userId, async (tx, user, cart) => {
    const dish = await loadDish(tx, input.dishId);
    if (!dish)
      return fail('DISH_NOT_FOUND', `Dish ${String(input.dishId)} does not exist.`, {
        dishId: input.dishId,
      });
    if (input.restaurantId !== undefined && dish.restaurantId !== input.restaurantId) {
      return fail(
        'DISH_NOT_IN_RESTAURANT',
        `Dish ${dish.id} is not on restaurant ${input.restaurantId}'s menu.`,
        {
          dishId: dish.id,
          restaurantId: input.restaurantId,
          actualRestaurantId: dish.restaurantId,
        },
      );
    }
    const problems = dishIssues(ctx, user, dish);
    if (problems.length > 0) {
      return failFromViolations(problems, `Dish ${dish.id} cannot be added to your cart.`, {
        dishId: dish.id,
      });
    }

    const hasItems = cart.items.length > 0;
    if (!replace && hasItems && cart.restaurantId !== dish.restaurantId) {
      return fail(
        'CART_RESTAURANT_CONFLICT',
        `Your cart has items from restaurant ${cart.restaurantId}. Ask the user whether to clear it and switch to ${dish.restaurantId}.`,
        {
          cartRestaurantId: cart.restaurantId,
          requestedRestaurantId: dish.restaurantId,
          cartItemCount: cart.items.reduce((s, i) => s + i.quantity, 0),
          resolution: 'switchRestaurant',
        },
      );
    }

    if (replace) await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
    const existing = replace ? undefined : cart.items.find((i) => i.dishId === dish.id);
    const newQuantity = (existing?.quantity ?? 0) + quantity;
    const total = quantityIssue(newQuantity, {
      dishId: dish.id,
      currentQuantity: existing?.quantity ?? 0,
      adding: quantity,
    });
    if (total) return failFromViolations([total], total.message);

    if (existing) {
      await tx.cartItem.update({
        where: { id: existing.id },
        data: { quantity: newQuantity, unitPriceSnapshotPaise: dish.pricePaise },
      });
    } else {
      await tx.cartItem.create({
        data: {
          cartId: cart.id,
          dishId: dish.id,
          quantity: newQuantity,
          unitPriceSnapshotPaise: dish.pricePaise,
        },
      });
    }
    await markCartChanged(ctx, tx, cart.id, dish.restaurantId);
    return finish(ctx, tx, user, cart.id);
  });
}

/** Adds `quantity` (default 1) of a dish: INCREMENTS an existing line. */
export function addItem(ctx: Ctx, userId: string, input: AddItemInput): Promise<Result<CartView>> {
  return addOrReplace(ctx, userId, input, false);
}

/**
 * Explicit, user-confirmed restaurant switch: validates the new dish first,
 * then atomically replaces the whole cart with it. Nothing is cleared if the
 * new dish is not allowed.
 */
export function switchRestaurant(
  ctx: Ctx,
  userId: string,
  input: AddItemInput,
): Promise<Result<CartView>> {
  return addOrReplace(ctx, userId, input, true);
}

function findLine(cart: CartWithItems, ref: unknown) {
  const parsed = ItemRefSchema.safeParse(ref);
  if (!parsed.success)
    return {
      error: fail<CartView>(
        'VALIDATION_ERROR',
        'Identify the cart line by exactly one of dishId or itemId.',
      ),
    };
  const line =
    'itemId' in parsed.data && parsed.data.itemId !== undefined
      ? UuidSchema.safeParse(parsed.data.itemId).success
        ? cart.items.find((i) => i.id === (parsed.data as { itemId: string }).itemId)
        : undefined
      : cart.items.find((i) => i.dishId === (parsed.data as { dishId: string }).dishId);
  // A line of another user's cart is simply not in this user's cart: same answer as "does not exist".
  if (!line)
    return { error: fail<CartView>('CART_ITEM_NOT_FOUND', 'That item is not in your cart.') };
  return { line };
}

/** SETS a line to exactly `quantity` (1-50). Re-validates the dish first. */
export async function setItemQuantity(
  ctx: Ctx,
  userId: string,
  input: ItemRef & { quantity: number },
): Promise<Result<CartView>> {
  const { quantity, ...ref } = input;
  const qty = quantityIssue(quantity);
  if (qty) return failFromViolations([qty], qty.message);
  return inUserTx(ctx, userId, async (tx, user, cart) => {
    const found = findLine(cart, ref);
    if ('error' in found) return found.error as Result<CartView>;
    const problems = dishIssues(ctx, user, found.line.dish);
    if (problems.length > 0) {
      return failFromViolations(
        problems,
        `Dish ${found.line.dishId} cannot be ordered right now.`,
        { dishId: found.line.dishId },
      );
    }
    await tx.cartItem.update({
      where: { id: found.line.id },
      data: { quantity, unitPriceSnapshotPaise: found.line.dish.pricePaise },
    });
    await markCartChanged(ctx, tx, cart.id, cart.restaurantId);
    return finish(ctx, tx, user, cart.id);
  });
}

/** Removes one line. Always allowed (even if the restaurant has since closed). */
export async function removeItem(
  ctx: Ctx,
  userId: string,
  ref: ItemRef,
): Promise<Result<CartView>> {
  return inUserTx(ctx, userId, async (tx, user, cart) => {
    const found = findLine(cart, ref);
    if ('error' in found) return found.error as Result<CartView>;
    await tx.cartItem.delete({ where: { id: found.line.id } });
    const remaining = cart.items.length - 1;
    await markCartChanged(ctx, tx, cart.id, remaining > 0 ? cart.restaurantId : null);
    return finish(ctx, tx, user, cart.id);
  });
}

/** Explicitly empties the cart (the user confirmed). */
export async function clearCart(ctx: Ctx, userId: string): Promise<Result<CartView>> {
  return inUserTx(ctx, userId, async (tx, user, cart) => {
    await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
    await markCartChanged(ctx, tx, cart.id, null);
    return finish(ctx, tx, user, cart.id);
  });
}

export type { CartWithItems };
