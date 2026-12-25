import type { Prisma, Restaurant } from '@twiggy/database';
import {
  evaluateDishEligibility,
  evaluateOrderAmount,
  type HighValueEvaluation,
  type OrderAmountEvaluation,
  type UserBudgetEvaluation,
} from '@twiggy/guardrails';
import { paiseToRupeeString } from '@twiggy/shared';
import { type CartWithItems, lockCart, quantityIssue } from './cart.js';
import {
  type Ctx,
  type DeliveryPoint,
  loadUserContext,
  restaurantOrderability,
  TX_OPTIONS,
  type UserContext,
} from './context.js';
import {
  CONFIRMATION_ID_PATTERN,
  canonicalJson,
  changedSnapshotComponents,
  encodeSnapshot,
  generateConfirmationId,
  hashConfirmationId,
  type SnapshotComponent,
  type SnapshotParts,
  sha256Hex,
} from './crypto.js';
import {
  type CommerceErrorCode,
  fail,
  failFromViolations,
  type Issue,
  issue,
  ok,
  type Result,
} from './errors.js';
import { type EtaEstimate, estimateEta } from './geo.js';
import { loadOrder, type OrderSummary, toOrderSummary } from './orders.js';

/*
 * Preview -> (approve) -> place
 * -----------------------------
 * previewOrder re-validates everything, then issues a confirmation ID bound to
 * the user, the cart (id, version, lines), current prices, the delivery point,
 * the user's restrictions, the total and an expiry. Only an HMAC of the ID is
 * stored. A new preview, or any cart mutation, invalidates earlier ones.
 *
 * Over ₹2,000, placement additionally needs approveHighValueOrder: a separate
 * explicit call from the authenticated user, recorded on the confirmation row.
 * Preview never implies approval. The user's own budget is a separate soft
 * limit: exceeding it is reported as a warning in the preview.
 *
 * placeOrder runs in one transaction: lock confirmation (FOR UPDATE) -> lock
 * cart (FOR UPDATE) -> re-derive the snapshot and re-run every policy -> check
 * approval -> consume confirmation + create order/items/event + clear cart +
 * record idempotency key. Any failure leaves nothing written.
 */

type Tx = Prisma.TransactionClient;

interface DraftLine {
  dishId: string;
  name: string;
  quantity: number;
  unitPricePaise: number;
  prepMinutes: number;
}

interface OrderDraft {
  restaurant: Restaurant;
  lines: DraftLine[];
  amounts: OrderAmountEvaluation;
  delivery: DeliveryPoint;
  eta: EtaEstimate;
}

export interface PreviewResult {
  /** Single-use, expiring. Shown once; only its hash is stored. Pass it to placeOrder. */
  confirmationId: string;
  expiresAt: string;
  restaurant: { id: string; name: string; city: string };
  items: {
    dishId: string;
    name: string;
    quantity: number;
    unitPricePaise: number;
    unitPriceRupees: string;
    lineTotalPaise: number;
    lineTotalRupees: string;
    priceChangedSinceAdded: boolean;
  }[];
  subtotalPaise: number;
  deliveryFeePaise: number;
  totalPaise: number;
  subtotalRupees: string;
  deliveryFeeRupees: string;
  totalRupees: string;
  delivery: { kind: DeliveryPoint['kind']; label: string; addressText: string | null };
  eta: EtaEstimate;
  budget: UserBudgetEvaluation;
  highValue: HighValueEvaluation;
  approvalsRequired: OrderAmountEvaluation['approvalsRequired'];
  /** True when approveHighValueOrder must be called before placeOrder. */
  requiresHighValueApproval: boolean;
  /** Non-blocking notices (over budget, prices changed since items were added). */
  warnings: Issue[];
}

/** Components bound into the confirmation. Works for empty carts too (for change detection). */
function snapshotParts(
  user: UserContext,
  cart: CartWithItems,
  deliveryFeePaise: number,
): SnapshotParts {
  const lines = [...cart.items].sort((a, b) => (a.dishId < b.dishId ? -1 : 1));
  return {
    cart: {
      cartId: cart.id,
      version: cart.version,
      restaurantId: cart.restaurantId,
      items: lines.map((i) => [i.dishId, i.quantity]),
    },
    prices: { items: lines.map((i) => [i.dishId, i.dish.pricePaise]), deliveryFeePaise },
    delivery: user.delivery
      ? {
          kind: user.delivery.kind,
          addressId: user.delivery.addressId,
          addressText: user.delivery.addressText,
          latitude: user.delivery.latitude,
          longitude: user.delivery.longitude,
        }
      : null,
    restrictions: {
      userId: user.id,
      city: user.city,
      diet: user.profile.diet,
      allergens: [...user.profile.allergens].sort(),
      budgetPaise: user.budgetPaise,
    },
  };
}

/** Re-runs every order policy on the locked cart. Returns the first failing category. */
function buildDraft(ctx: Ctx, user: UserContext, cart: CartWithItems): Result<OrderDraft> {
  if (cart.items.length === 0) return fail('CART_EMPTY', 'Your cart is empty.');
  if (!user.delivery) {
    return fail('DELIVERY_LOCATION_UNAVAILABLE', 'No delivery location is known for this user.');
  }
  const restaurant = cart.restaurant;
  if (!restaurant || cart.items.some((i) => i.dish.restaurantId !== restaurant.id)) {
    return fail(
      'CART_RESTAURANT_CONFLICT',
      'The cart contains dishes from more than one restaurant.',
    );
  }

  const orderability = restaurantOrderability(ctx, user, restaurant);
  if (!orderability.orderable) {
    return failFromViolations(
      orderability.issues,
      `Restaurant ${restaurant.id} cannot take this order now.`,
      {
        restaurantId: restaurant.id,
      },
    );
  }

  const lineIssues: Issue[] = [];
  for (const item of cart.items) {
    const decision = evaluateDishEligibility(user.profile, {
      id: item.dish.id,
      vegType: item.dish.vegType,
      jainFriendly: item.dish.jainFriendly,
      allergens: item.dish.allergens,
    });
    lineIssues.push(...decision.violations);
    const qty = quantityIssue(item.quantity, { dishId: item.dishId });
    if (qty) lineIssues.push(qty);
  }
  if (lineIssues.length > 0) {
    return failFromViolations(
      lineIssues,
      'Some items in your cart are not allowed for your profile.',
      {
        dishIds: [...new Set(lineIssues.map((i) => i.details.dishId).filter(Boolean))],
      },
    );
  }

  const lines: DraftLine[] = cart.items.map((i) => ({
    dishId: i.dishId,
    name: i.dish.name,
    quantity: i.quantity,
    unitPricePaise: i.dish.pricePaise,
    prepMinutes: i.dish.prepMinutes,
  }));
  const amount = evaluateOrderAmount({
    lines: lines.map((l) => ({
      id: l.dishId,
      unitPricePaise: l.unitPricePaise,
      quantity: l.quantity,
    })),
    deliveryFeePaise: ctx.config.deliveryFeePaise,
    budgetPaise: user.budgetPaise,
  });
  if (!amount.ok) return failFromViolations(amount.violations, 'The order amount is invalid.');

  const prep = Math.max(...lines.map((l) => l.prepMinutes));
  return ok({
    restaurant,
    lines,
    amounts: amount.evaluation,
    delivery: user.delivery,
    eta: estimateEta(prep, restaurant, user.delivery),
  });
}

const CHANGE_CODES: Record<SnapshotComponent, CommerceErrorCode> = {
  cart: 'CART_CHANGED',
  prices: 'PRICE_CHANGED',
  delivery: 'ADDRESS_CHANGED',
  restrictions: 'RESTRICTIONS_CHANGED',
};

interface ConfirmationRow {
  id: string;
  user_id: string;
  cart_id: string;
  snapshot_hash: string;
  total_snapshot_paise: number;
  expires_at: Date;
  consumed_at: Date | null;
  invalidated_at: Date | null;
  additional_approval_required: boolean;
  additional_approval_granted_at: Date | null;
}

async function lockConfirmation(
  ctx: Ctx,
  tx: Tx,
  secretHash: string,
): Promise<ConfirmationRow | null> {
  const [row] = await tx.$queryRaw<ConfirmationRow[]>`
    SELECT id, user_id, cart_id, snapshot_hash, total_snapshot_paise, expires_at, consumed_at,
           invalidated_at, additional_approval_required, additional_approval_granted_at
    FROM ${ctx.t.confirmations} WHERE secret_hash = ${secretHash} FOR UPDATE`;
  return row ?? null;
}

function parseConfirmationId(value: unknown): Result<string> {
  if (value === undefined || value === null || value === '') {
    return fail(
      'CONFIRMATION_REQUIRED',
      'A confirmation ID from previewOrder is required to place an order.',
    );
  }
  if (typeof value !== 'string' || !CONFIRMATION_ID_PATTERN.test(value)) {
    return fail(
      'CONFIRMATION_INVALID',
      'That confirmation ID is not valid. Preview the order again.',
    );
  }
  return ok(value);
}

/**
 * Validates a locked confirmation for this user against the CURRENT state.
 * Order: ownership -> consumed -> expired -> stale (invalidated or snapshot changed).
 */
function checkConfirmation(
  ctx: Ctx,
  conf: ConfirmationRow | null,
  userId: string,
  cart: CartWithItems | null,
  currentSnapshot: string | null,
): Result<ConfirmationRow> {
  // Unknown and other users' confirmations are indistinguishable to the caller.
  if (!conf || conf.user_id !== userId) {
    return fail(
      'CONFIRMATION_INVALID',
      'That confirmation ID is not valid. Preview the order again.',
    );
  }
  if (conf.consumed_at) {
    return fail(
      'CONFIRMATION_CONSUMED',
      'This confirmation has already been used to place an order.',
    );
  }
  if (conf.expires_at.getTime() <= ctx.now().getTime()) {
    return fail('CONFIRMATION_EXPIRED', 'This confirmation has expired. Preview the order again.', {
      expiredAt: conf.expires_at.toISOString(),
    });
  }
  const changes =
    !cart || !currentSnapshot || cart.id !== conf.cart_id
      ? (['cart'] as SnapshotComponent[])
      : changedSnapshotComponents(conf.snapshot_hash, currentSnapshot);
  if (conf.invalidated_at || changes.length > 0) {
    const first = changes[0];
    return fail(
      first ? CHANGE_CODES[first] : 'CONFIRMATION_INVALIDATED',
      first
        ? `Your order changed since the preview (${changes.join(', ')}). Preview the order again.`
        : 'This confirmation was replaced by a newer preview. Use the latest one or preview again.',
      { changes, invalidated: conf.invalidated_at !== null },
    );
  }
  return ok(conf);
}

/** Creates a fresh, single-use confirmation for the user's current cart. */
export async function previewOrder(ctx: Ctx, userId: string): Promise<Result<PreviewResult>> {
  return ctx.prisma.$transaction(async (tx) => {
    const userResult = await loadUserContext(tx, userId);
    if (!userResult.ok) return userResult;
    const user = userResult.data;
    const cart = await lockCart(ctx, tx, userId);
    const draftResult = buildDraft(ctx, user, cart);
    if (!draftResult.ok) return draftResult;
    const draft = draftResult.data;
    const now = ctx.now();

    // Only the newest preview of a cart is usable.
    await tx.orderConfirmation.updateMany({
      where: { cartId: cart.id, consumedAt: null, invalidatedAt: null },
      data: { invalidatedAt: now },
    });

    const confirmationId = generateConfirmationId();
    const expiresAt = new Date(now.getTime() + ctx.config.confirmationTtlSeconds * 1000);
    const { totals, budget, highValue, approvalsRequired } = draft.amounts;
    await tx.orderConfirmation.create({
      data: {
        userId: user.id,
        cartId: cart.id,
        cartVersion: cart.version,
        secretHash: hashConfirmationId(ctx.config.authSecret, confirmationId),
        snapshotHash: encodeSnapshot(snapshotParts(user, cart, ctx.config.deliveryFeePaise)),
        totalSnapshotPaise: totals.totalPaise,
        additionalApprovalRequired: highValue.approvalRequired,
        createdAt: now,
        expiresAt,
      },
    });

    const warnings: Issue[] = [];
    if (budget.status === 'over_budget') warnings.push(budget.violation);
    for (const item of cart.items) {
      if (item.unitPriceSnapshotPaise !== item.dish.pricePaise) {
        warnings.push(
          issue(
            'PRICE_CHANGED',
            `The price of ${item.dishId} changed since it was added; the current price is used.`,
            {
              dishId: item.dishId,
              previousPricePaise: item.unitPriceSnapshotPaise,
              currentPricePaise: item.dish.pricePaise,
            },
          ),
        );
      }
    }

    return ok({
      confirmationId,
      expiresAt: expiresAt.toISOString(),
      restaurant: {
        id: draft.restaurant.id,
        name: draft.restaurant.name,
        city: draft.restaurant.city,
      },
      items: draft.lines.map((l) => {
        const item = cart.items.find((i) => i.dishId === l.dishId);
        return {
          dishId: l.dishId,
          name: l.name,
          quantity: l.quantity,
          unitPricePaise: l.unitPricePaise,
          unitPriceRupees: paiseToRupeeString(l.unitPricePaise),
          lineTotalPaise: l.unitPricePaise * l.quantity,
          lineTotalRupees: paiseToRupeeString(l.unitPricePaise * l.quantity),
          priceChangedSinceAdded: item ? item.unitPriceSnapshotPaise !== l.unitPricePaise : false,
        };
      }),
      subtotalPaise: totals.subtotalPaise,
      deliveryFeePaise: totals.deliveryFeePaise,
      totalPaise: totals.totalPaise,
      subtotalRupees: paiseToRupeeString(totals.subtotalPaise),
      deliveryFeeRupees: paiseToRupeeString(totals.deliveryFeePaise),
      totalRupees: paiseToRupeeString(totals.totalPaise),
      delivery: {
        kind: draft.delivery.kind,
        label: draft.delivery.label,
        addressText: draft.delivery.addressText,
      },
      eta: draft.eta,
      budget,
      highValue,
      approvalsRequired,
      requiresHighValueApproval: highValue.approvalRequired,
      warnings,
    });
  }, TX_OPTIONS);
}

export interface ApprovalResult {
  approved: true;
  totalPaise: number;
  totalRupees: string;
  expiresAt: string;
}

/**
 * Records the authenticated user's explicit approval of a high-value (> ₹2,000)
 * order on THIS confirmation only. Fails if the confirmation is not theirs, is
 * stale/expired/used, or does not need approval. Re-validates the snapshot so
 * an approval can never attach to a cart that has changed.
 */
export async function approveHighValueOrder(
  ctx: Ctx,
  userId: string,
  input: { confirmationId: unknown },
): Promise<Result<ApprovalResult>> {
  const id = parseConfirmationId(input.confirmationId);
  if (!id.ok) return id;
  return ctx.prisma.$transaction(async (tx) => {
    const userResult = await loadUserContext(tx, userId);
    if (!userResult.ok) return userResult;
    const conf = await lockConfirmation(
      ctx,
      tx,
      hashConfirmationId(ctx.config.authSecret, id.data),
    );
    const cart = conf && conf.user_id === userId ? await lockCart(ctx, tx, userId) : null;
    const current = cart
      ? encodeSnapshot(snapshotParts(userResult.data, cart, ctx.config.deliveryFeePaise))
      : null;
    const checked = checkConfirmation(ctx, conf, userId, cart, current);
    if (!checked.ok) return checked;
    const row = checked.data;
    if (!row.additional_approval_required) {
      return fail(
        'APPROVAL_NOT_REQUIRED',
        'This order is not above ₹2,000, so no additional approval is needed.',
      );
    }
    if (!row.additional_approval_granted_at) {
      await tx.orderConfirmation.update({
        where: { id: row.id },
        data: { additionalApprovalGrantedAt: ctx.now() },
      });
    }
    return ok({
      approved: true,
      totalPaise: row.total_snapshot_paise,
      totalRupees: paiseToRupeeString(row.total_snapshot_paise),
      expiresAt: row.expires_at.toISOString(),
    });
  }, TX_OPTIONS);
}

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

export interface PlaceOrderInput {
  confirmationId: unknown;
  /** Optional client retry key. The same key returns the same order instead of a new one. */
  idempotencyKey?: unknown;
}

export type PlaceOrderResult = OrderSummary & { replayed: boolean };

class ConcurrentPlacementError extends Error {}

/** Places the order for a valid, unexpired, unused confirmation. Atomic and replay-safe. */
export async function placeOrder(
  ctx: Ctx,
  userId: string,
  input: PlaceOrderInput,
): Promise<Result<PlaceOrderResult>> {
  const id = parseConfirmationId(input.confirmationId);
  if (!id.ok) return id;
  const key = input.idempotencyKey;
  if (key !== undefined && (typeof key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(key))) {
    return fail(
      'VALIDATION_ERROR',
      'The idempotency key must be 8-128 characters of letters, digits, _ . : -',
    );
  }
  const secretHash = hashConfirmationId(ctx.config.authSecret, id.data);
  const requestHash = sha256Hex(
    canonicalJson({ operation: 'place_order', confirmation: secretHash }),
  );

  const replay = async (db: Tx | Ctx['prisma']): Promise<Result<PlaceOrderResult> | null> => {
    if (typeof key !== 'string') return null;
    const record = await db.idempotencyRecord.findUnique({
      where: { userId_key: { userId, key } },
    });
    if (!record) return null;
    if (record.requestHash !== requestHash) {
      return fail(
        'IDEMPOTENCY_KEY_REUSED',
        'This idempotency key was already used for a different request.',
      );
    }
    const order = record.responseReference ? await loadOrder(db, record.responseReference) : null;
    if (!order || order.userId !== userId) return null;
    return ok({ ...toOrderSummary(order), replayed: true });
  };

  try {
    return await ctx.prisma.$transaction(async (tx) => {
      const userResult = await loadUserContext(tx, userId);
      if (!userResult.ok) return userResult;
      const user = userResult.data;
      const replayed = await replay(tx);
      if (replayed) return replayed;

      const conf = await lockConfirmation(ctx, tx, secretHash);
      if (conf && conf.user_id === userId && conf.consumed_at) {
        // A concurrent request with the same key may have just committed.
        const again = await replay(tx);
        if (again) return again;
      }
      const cart = conf && conf.user_id === userId ? await lockCart(ctx, tx, userId) : null;
      const current = cart
        ? encodeSnapshot(snapshotParts(user, cart, ctx.config.deliveryFeePaise))
        : null;
      const checked = checkConfirmation(ctx, conf, userId, cart, current);
      if (!checked.ok || !cart)
        return checked.ok ? fail('CART_CHANGED', 'Your cart changed.') : checked;
      const row = checked.data;

      const draftResult = buildDraft(ctx, user, cart);
      if (!draftResult.ok) return draftResult;
      const draft = draftResult.data;
      const { totals, highValue } = draft.amounts;
      if (
        highValue.approvalRequired &&
        !(row.additional_approval_required && row.additional_approval_granted_at)
      ) {
        return fail(
          'HIGH_VALUE_APPROVAL_REQUIRED',
          `The total ₹${paiseToRupeeString(totals.totalPaise)} is above ₹2,000. The user must explicitly approve this order first.`,
          { totalPaise: totals.totalPaise, thresholdPaise: highValue.thresholdPaise },
          [
            highValue.approvalRequired
              ? highValue.violation
              : issue('HIGH_VALUE_APPROVAL_REQUIRED', 'Approval required.'),
          ],
        );
      }

      // --- All checks passed: write everything atomically. ---
      const now = ctx.now();
      const consumed = await tx.orderConfirmation.updateMany({
        where: { id: row.id, consumedAt: null, invalidatedAt: null },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) throw new ConcurrentPlacementError();

      const order = await tx.order.create({
        data: {
          userId,
          restaurantId: draft.restaurant.id,
          confirmationId: row.id,
          status: 'PLACED',
          subtotalPaise: totals.subtotalPaise,
          deliveryFeePaise: totals.deliveryFeePaise,
          totalPaise: totals.totalPaise,
          deliveryAddressSnapshot: { ...draft.delivery },
          createdAt: now,
          updatedAt: now,
          items: {
            create: draft.lines.map((l) => ({
              dishId: l.dishId,
              dishNameSnapshot: l.name,
              quantity: l.quantity,
              unitPriceSnapshotPaise: l.unitPricePaise,
            })),
          },
          statusEvents: {
            create: { status: 'PLACED', note: 'Order placed by customer', occurredAt: now },
          },
        },
      });

      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      await tx.cart.update({
        where: { id: cart.id },
        data: { version: { increment: 1 }, restaurantId: null },
      });
      await tx.orderConfirmation.updateMany({
        where: { cartId: cart.id, consumedAt: null, invalidatedAt: null },
        data: { invalidatedAt: now },
      });
      if (typeof key === 'string') {
        await tx.idempotencyRecord.create({
          data: { userId, key, requestHash, responseReference: order.id },
        });
      }

      const full = await loadOrder(tx, order.id);
      if (!full) throw new Error('order vanished inside its own transaction');
      return ok({ ...toOrderSummary(full), replayed: false });
    }, TX_OPTIONS);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (error instanceof ConcurrentPlacementError || code === 'P2002' || code === 'P2034') {
      // Lost a race: another request consumed this confirmation or used this key.
      const replayed = await replay(ctx.prisma);
      if (replayed) return replayed;
      return fail(
        'CONFIRMATION_CONSUMED',
        'This confirmation has already been used to place an order.',
      );
    }
    throw error;
  }
}
