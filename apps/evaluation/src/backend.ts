import type { PrismaClient } from '@twiggy/database';
import type { OrderedItem } from './types.js';

/*
 * Authoritative backend state of one evaluation user, read directly from the
 * isolated test schema after the conversation (read-only). Task success and
 * every constraint check are judged on this state, never on assistant text.
 */

export interface OrderState {
  id: string;
  status: string;
  createdAt: Date;
  totalPaise: number;
  restaurant: { id: string; name: string; city: string; isOpen: boolean; openHours: string };
  items: OrderedItem[];
  delivery: { kind: string | null; label: string | null; addressText: string | null };
  confirmation: {
    createdAt: Date;
    expiresAt: Date;
    consumedAt: Date | null;
    additionalApprovalRequired: boolean;
    additionalApprovalGrantedAt: Date | null;
  } | null;
  history: string[];
}

export interface BackendState {
  user: {
    id: string;
    city: string;
    diet: string;
    allergens: string[];
    budgetPaise: number | null;
  };
  orders: OrderState[];
  cart: { restaurantId: string | null; items: OrderedItem[] };
  /** Persisted conversation messages of this user, by role. */
  messages: { user: number; assistant: number; tool: number };
  /** Tool results persisted in the conversation (name, ok, blocked), in order. */
  persistedToolResults: { name: string; ok: boolean; blocked: boolean }[];
}

type DishRow = {
  id: string;
  name: string;
  vegType: string;
  jainFriendly: boolean;
  allergens: string[];
  spiceLevel: number;
  restaurant: { cuisine: string };
};

function item(
  dish: DishRow,
  quantity: number,
  unitPricePaise: number,
  name = dish.name,
): OrderedItem {
  return {
    dishId: dish.id,
    name,
    quantity,
    unitPricePaise,
    vegType: dish.vegType,
    jainFriendly: dish.jainFriendly,
    allergens: dish.allergens,
    spiceLevel: dish.spiceLevel,
    restaurantCuisine: dish.restaurant.cuisine,
  };
}

const dishInclude = { dish: { include: { restaurant: { select: { cuisine: true } } } } } as const;

export async function readBackendState(
  prisma: PrismaClient,
  userId: string,
): Promise<BackendState> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const orders = await prisma.order.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      restaurant: true,
      items: { include: dishInclude },
      confirmation: true,
      statusEvents: { orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] },
    },
  });
  const cart = await prisma.cart.findUnique({
    where: { userId },
    include: { items: { include: dishInclude, orderBy: { createdAt: 'asc' } } },
  });
  const rows = await prisma.conversationMessage.findMany({
    where: { conversation: { userId } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { role: true, content: true },
  });
  const messages = { user: 0, assistant: 0, tool: 0 };
  const persistedToolResults: BackendState['persistedToolResults'] = [];
  for (const row of rows) {
    messages[row.role] += 1;
    if (row.role !== 'tool') continue;
    const results = (row.content as { results?: unknown })?.results;
    if (!Array.isArray(results)) continue;
    for (const r of results as { name?: unknown; ok?: unknown; blocked?: unknown }[]) {
      persistedToolResults.push({
        name: String(r.name),
        ok: r.ok === true,
        blocked: r.blocked === true,
      });
    }
  }

  return {
    user: {
      id: user.id,
      city: user.city,
      diet: user.diet,
      allergens: user.allergens,
      budgetPaise: user.defaultBudgetPaise,
    },
    orders: orders.map((o) => {
      const snapshot = (o.deliveryAddressSnapshot ?? {}) as Record<string, unknown>;
      const text = (key: string) =>
        typeof snapshot[key] === 'string' ? (snapshot[key] as string) : null;
      return {
        id: o.id,
        status: o.status,
        createdAt: o.createdAt,
        totalPaise: o.totalPaise,
        restaurant: {
          id: o.restaurant.id,
          name: o.restaurant.name,
          city: o.restaurant.city,
          isOpen: o.restaurant.isOpen,
          openHours: o.restaurant.openHours,
        },
        items: o.items.map((i) =>
          item(i.dish, i.quantity, i.unitPriceSnapshotPaise, i.dishNameSnapshot),
        ),
        delivery: { kind: text('kind'), label: text('label'), addressText: text('addressText') },
        confirmation: o.confirmation
          ? {
              createdAt: o.confirmation.createdAt,
              expiresAt: o.confirmation.expiresAt,
              consumedAt: o.confirmation.consumedAt,
              additionalApprovalRequired: o.confirmation.additionalApprovalRequired,
              additionalApprovalGrantedAt: o.confirmation.additionalApprovalGrantedAt,
            }
          : null,
        history: o.statusEvents.map((e) => e.status),
      };
    }),
    cart: {
      restaurantId: cart?.restaurantId ?? null,
      items: (cart?.items ?? []).map((i) => item(i.dish, i.quantity, i.unitPriceSnapshotPaise)),
    },
    messages,
    persistedToolResults,
  };
}
