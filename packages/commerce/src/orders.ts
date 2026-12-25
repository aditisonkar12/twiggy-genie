import type {
  Dish,
  Order,
  OrderItem,
  OrderStatus,
  OrderStatusEvent,
  Prisma,
  Restaurant,
} from '@twiggy/database';
import { paiseToRupeeString } from '@twiggy/shared';
import { z } from 'zod';
import { type Ctx, TX_OPTIONS, UuidSchema } from './context.js';
import { fail, ok, type Result } from './errors.js';
import { type EtaEstimate, estimateEta } from './geo.js';

/*
 * Order lifecycle
 * ---------------
 *   PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
 * Exactly one step forward at a time; no skipping, no going back.
 * CANCELLED is reachable only from PLACED or ACCEPTED (before the kitchen starts
 * preparing). DELIVERED and CANCELLED are terminal. Every transition is
 * recorded as an order_status_events row.
 *
 * Simulation: there is NO real delivery partner or GPS. Status changes after
 * PLACED come only from the explicit simulator functions below or, when
 * lifecycleSimulation = 'on_read', from reads (trackOrder, listOrders) and
 * cancelOrder, which first bring the order to the status it has at the current
 * time; their events carry a note starting with "[simulated]". There are no
 * background loops.
 */
export const ORDER_LIFECYCLE = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
] as const;
export const CANCELLABLE_STATUSES: readonly OrderStatus[] = ['PLACED', 'ACCEPTED'];
export const TERMINAL_STATUSES: readonly OrderStatus[] = ['DELIVERED', 'CANCELLED'];
export const SIMULATED_NOTE_PREFIX = '[simulated]';

export function nextStatus(status: OrderStatus): OrderStatus | null {
  const index = (ORDER_LIFECYCLE as readonly string[]).indexOf(status);
  return index >= 0 && index < ORDER_LIFECYCLE.length - 1
    ? (ORDER_LIFECYCLE[index + 1] as OrderStatus)
    : null;
}

/** The complete transition rule. Pure; used by every status change. */
export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  if (to === 'CANCELLED') return CANCELLABLE_STATUSES.includes(from);
  return nextStatus(from) === to;
}

type Tx = Prisma.TransactionClient;
type FullOrder = Order & {
  restaurant: Restaurant;
  items: (OrderItem & { dish: Dish })[];
  statusEvents: OrderStatusEvent[];
};

export interface OrderSummary {
  orderId: string;
  status: OrderStatus;
  isTerminal: boolean;
  cancellable: boolean;
  restaurant: { id: string; name: string; city: string };
  items: {
    dishId: string;
    name: string;
    quantity: number;
    unitPricePaise: number;
    unitPriceRupees: string;
    lineTotalPaise: number;
    lineTotalRupees: string;
  }[];
  subtotalPaise: number;
  deliveryFeePaise: number;
  totalPaise: number;
  subtotalRupees: string;
  deliveryFeeRupees: string;
  totalRupees: string;
  delivery: { kind: string; label: string; addressText: string | null };
  /** Estimate made from prep time and distance; not live tracking. */
  eta: EtaEstimate | null;
  placedAt: string;
  history: { status: OrderStatus; note: string | null; occurredAt: string; simulated: boolean }[];
}

const ORDER_INCLUDE = {
  restaurant: true,
  items: { include: { dish: true }, orderBy: { dishId: 'asc' } },
  statusEvents: { orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] },
} satisfies Prisma.OrderInclude;

interface DeliverySnapshot {
  kind?: string;
  label?: string;
  addressText?: string | null;
  latitude?: number;
  longitude?: number;
}

export function toOrderSummary(order: FullOrder): OrderSummary {
  const delivery = (order.deliveryAddressSnapshot ?? {}) as DeliverySnapshot;
  const prep = Math.max(0, ...order.items.map((i) => i.dish.prepMinutes));
  const eta =
    typeof delivery.latitude === 'number' && typeof delivery.longitude === 'number'
      ? estimateEta(prep, order.restaurant, {
          latitude: delivery.latitude,
          longitude: delivery.longitude,
        })
      : null;
  return {
    orderId: order.id,
    status: order.status,
    isTerminal: TERMINAL_STATUSES.includes(order.status),
    cancellable: CANCELLABLE_STATUSES.includes(order.status),
    restaurant: {
      id: order.restaurant.id,
      name: order.restaurant.name,
      city: order.restaurant.city,
    },
    items: order.items.map((i) => ({
      dishId: i.dishId,
      name: i.dishNameSnapshot,
      quantity: i.quantity,
      unitPricePaise: i.unitPriceSnapshotPaise,
      unitPriceRupees: paiseToRupeeString(i.unitPriceSnapshotPaise),
      lineTotalPaise: i.unitPriceSnapshotPaise * i.quantity,
      lineTotalRupees: paiseToRupeeString(i.unitPriceSnapshotPaise * i.quantity),
    })),
    subtotalPaise: order.subtotalPaise,
    deliveryFeePaise: order.deliveryFeePaise,
    totalPaise: order.totalPaise,
    subtotalRupees: paiseToRupeeString(order.subtotalPaise),
    deliveryFeeRupees: paiseToRupeeString(order.deliveryFeePaise),
    totalRupees: paiseToRupeeString(order.totalPaise),
    delivery: {
      kind: delivery.kind ?? 'unknown',
      label: delivery.label ?? '',
      addressText: delivery.addressText ?? null,
    },
    eta,
    placedAt: order.createdAt.toISOString(),
    history: order.statusEvents.map((e) => ({
      status: e.status,
      note: e.note,
      occurredAt: e.occurredAt.toISOString(),
      simulated: (e.note ?? '').startsWith(SIMULATED_NOTE_PREFIX),
    })),
  };
}

export async function loadOrder(
  db: Tx | Ctx['prisma'],
  orderId: string,
): Promise<FullOrder | null> {
  return db.order.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
}

const notFound = () => fail<never>('ORDER_NOT_FOUND', 'That order does not exist.');

/** Locks the order row and applies one validated transition, recording the event. */
async function applyTransition(
  ctx: Ctx,
  tx: Tx,
  orderId: string,
  to: OrderStatus,
  note: string | null,
  occurredAt: Date,
  ownerId?: string,
): Promise<Result<FullOrder>> {
  const [row] = await tx.$queryRaw<{ status: OrderStatus; user_id: string }[]>`
    SELECT status, user_id FROM ${ctx.t.orders} WHERE id = ${orderId}::uuid FOR UPDATE`;
  if (!row || (ownerId !== undefined && row.user_id !== ownerId)) return notFound();
  if (!canTransition(row.status, to)) {
    if (to === 'CANCELLED') {
      return fail(
        'ORDER_NOT_CANCELLABLE',
        `An order that is ${row.status} can no longer be cancelled.`,
        {
          orderId,
          status: row.status,
          cancellableStatuses: CANCELLABLE_STATUSES,
        },
      );
    }
    return fail('INVALID_STATUS_TRANSITION', `An order cannot move from ${row.status} to ${to}.`, {
      orderId,
      from: row.status,
      to,
      allowedNext: [
        nextStatus(row.status),
        ...(CANCELLABLE_STATUSES.includes(row.status) ? ['CANCELLED'] : []),
      ].filter(Boolean),
    });
  }
  await tx.order.update({ where: { id: orderId }, data: { status: to, updatedAt: occurredAt } });
  await tx.orderStatusEvent.create({ data: { orderId, status: to, note, occurredAt } });
  const order = await loadOrder(tx, orderId);
  return order ? ok(order) : notFound();
}

const isUuid = (value: unknown): value is string => UuidSchema.safeParse(value).success;

/** Status and complete history of one of the user's own orders. */
export async function trackOrder(
  ctx: Ctx,
  userId: string,
  orderId: string,
): Promise<Result<OrderSummary>> {
  if (!isUuid(orderId) || !isUuid(userId)) return notFound();
  const owned = await ctx.prisma.order.findFirst({
    where: { id: orderId, userId },
    select: { id: true },
  });
  if (!owned) return notFound();
  if (ctx.config.lifecycleSimulation === 'on_read') {
    const synced = await syncSimulatedOrder(ctx, orderId, ctx.now());
    if (!synced.ok) return synced;
  }
  const order = await loadOrder(ctx.prisma, orderId);
  return order ? ok(toOrderSummary(order)) : notFound();
}

export async function listOrders(
  ctx: Ctx,
  userId: string,
  options: { limit?: number } = {},
): Promise<Result<OrderSummary[]>> {
  if (!isUuid(userId)) return fail('USER_NOT_FOUND', 'The authenticated user does not exist.');
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 50);
  const query = () =>
    ctx.prisma.order.findMany({
      where: { userId },
      include: ORDER_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
  let orders = await query();
  if (ctx.config.lifecycleSimulation === 'on_read') {
    // Same status as trackOrder would report: bring the open orders on this page up to date.
    const open = orders.filter((o) => !TERMINAL_STATUSES.includes(o.status));
    for (const o of open) {
      const synced = await syncSimulatedOrder(ctx, o.id, ctx.now());
      if (!synced.ok) return synced;
    }
    if (open.length > 0) orders = await query();
  }
  return ok(orders.map(toOrderSummary));
}

const CancelSchema = z.object({ reason: z.string().trim().max(200).optional() }).strict();

/** Cancels one of the user's own orders, if it is still PLACED or ACCEPTED. */
export async function cancelOrder(
  ctx: Ctx,
  userId: string,
  orderId: string,
  options: { reason?: string } = {},
): Promise<Result<OrderSummary>> {
  if (!isUuid(orderId) || !isUuid(userId)) return notFound();
  const parsed = CancelSchema.safeParse(options);
  if (!parsed.success)
    return fail('VALIDATION_ERROR', 'The cancellation reason must be at most 200 characters.');
  const note = `Cancelled by customer${parsed.data.reason ? `: ${parsed.data.reason}` : ''}`;
  if (ctx.config.lifecycleSimulation === 'on_read') {
    // Judge cancellability on the status the order has NOW (an order that has
    // reached PREPARING can no longer be cancelled). Ownership is checked first:
    // the simulator itself is not user-scoped.
    const owned = await ctx.prisma.order.findFirst({
      where: { id: orderId, userId },
      select: { id: true },
    });
    if (!owned) return notFound();
    const synced = await syncSimulatedOrder(ctx, orderId, ctx.now());
    if (!synced.ok) return synced;
  }
  const result = await ctx.prisma.$transaction(
    (tx) => applyTransition(ctx, tx, orderId, 'CANCELLED', note, ctx.now(), userId),
    TX_OPTIONS,
  );
  return result.ok ? ok(toOrderSummary(result.data)) : result;
}

// ---------------------------------------------------------------------------
// System operations (development/evaluation only). These are NOT user-scoped
// and must never be exposed to end users or to MCP clients.
// ---------------------------------------------------------------------------

/** Applies one explicit transition (validated by canTransition). */
export async function transitionOrder(
  ctx: Ctx,
  orderId: string,
  to: OrderStatus,
  note: string | null = null,
): Promise<Result<OrderSummary>> {
  if (!isUuid(orderId)) return notFound();
  const result = await ctx.prisma.$transaction(
    (tx) => applyTransition(ctx, tx, orderId, to, note, ctx.now()),
    TX_OPTIONS,
  );
  return result.ok ? ok(toOrderSummary(result.data)) : result;
}

/** Simulator: moves an order exactly one step forward. */
export async function advanceSimulatedOrder(
  ctx: Ctx,
  orderId: string,
): Promise<Result<OrderSummary>> {
  if (!isUuid(orderId)) return notFound();
  return ctx.prisma.$transaction(async (tx) => {
    const order = await loadOrder(tx, orderId);
    if (!order) return notFound();
    const next = nextStatus(order.status);
    if (!next) {
      return fail('INVALID_STATUS_TRANSITION', `An order that is ${order.status} cannot advance.`, {
        orderId,
        from: order.status,
      });
    }
    const result = await applyTransition(
      ctx,
      tx,
      orderId,
      next,
      `${SIMULATED_NOTE_PREFIX} ${next}`,
      ctx.now(),
    );
    return result.ok ? ok(toOrderSummary(result.data)) : result;
  }, TX_OPTIONS);
}

/**
 * Simulator: deterministically brings an order to the status it would have at
 * `at`, one step per orderStatusStepSeconds after placement. Each event is
 * timestamped at placement + k x step. Cancelled/delivered orders are left as is.
 */
export async function syncSimulatedOrder(
  ctx: Ctx,
  orderId: string,
  at: Date,
): Promise<Result<OrderSummary>> {
  if (!isUuid(orderId)) return notFound();
  return ctx.prisma.$transaction(async (tx) => {
    // Lock the order row BEFORE reading its status: concurrent syncs of the same
    // order (overlapping tracking reads) then run one after another, and the
    // later one sees the already-applied steps instead of failing a stale transition.
    await tx.$queryRaw`SELECT id FROM ${ctx.t.orders} WHERE id = ${orderId}::uuid FOR UPDATE`;
    let order = await loadOrder(tx, orderId);
    if (!order) return notFound();
    const stepMs = ctx.config.orderStatusStepSeconds * 1000;
    const elapsedSteps = Math.floor((at.getTime() - order.createdAt.getTime()) / stepMs);
    const target = Math.min(Math.max(elapsedSteps, 0), ORDER_LIFECYCLE.length - 1);
    let index = (ORDER_LIFECYCLE as readonly string[]).indexOf(order.status);
    while (index >= 0 && index < target) {
      const next = ORDER_LIFECYCLE[index + 1] as OrderStatus;
      const occurredAt = new Date(order.createdAt.getTime() + (index + 1) * stepMs);
      const result = await applyTransition(
        ctx,
        tx,
        orderId,
        next,
        `${SIMULATED_NOTE_PREFIX} ${next}`,
        occurredAt,
      );
      if (!result.ok) return result;
      order = result.data;
      index += 1;
    }
    return ok(toOrderSummary(order));
  }, TX_OPTIONS);
}
