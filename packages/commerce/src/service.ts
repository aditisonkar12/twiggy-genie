import type { OrderStatus } from '@twiggy/database';
import {
  type AddItemInput,
  addItem,
  clearCart,
  type ItemRef,
  removeItem,
  setItemQuantity,
  switchRestaurant,
  viewCart,
} from './cart.js';
import {
  getMenu,
  getRestaurant,
  type MenuFilters,
  type SearchFilters,
  searchRestaurants,
} from './catalog.js';
import {
  approveHighValueOrder,
  type PlaceOrderInput,
  placeOrder,
  previewOrder,
} from './checkout.js';
import { type CommerceDeps, createCtx } from './context.js';
import {
  advanceSimulatedOrder,
  cancelOrder,
  listOrders,
  syncSimulatedOrder,
  trackOrder,
  transitionOrder,
} from './orders.js';

/**
 * The commerce service. Every customer operation takes the AUTHENTICATED user
 * ID as its first argument; it must come from the caller's auth layer (session
 * or bearer token), never from request/tool arguments. Operations return
 * Result<T> ({ ok: true, data } | { ok: false, error }) with stable error codes.
 */
export function createCommerceService(deps: CommerceDeps) {
  const ctx = createCtx(deps);
  return {
    config: ctx.config,

    // Discovery and menus (closed restaurants stay visible; orderability is labelled).
    searchRestaurants: (userId: string, filters?: SearchFilters) =>
      searchRestaurants(ctx, userId, filters),
    getRestaurant: (userId: string, restaurantId: string) =>
      getRestaurant(ctx, userId, restaurantId),
    getMenu: (userId: string, restaurantId: string, filters?: MenuFilters) =>
      getMenu(ctx, userId, restaurantId, filters),

    // Cart (one per user, one restaurant at a time).
    viewCart: (userId: string) => viewCart(ctx, userId),
    addItem: (userId: string, input: AddItemInput) => addItem(ctx, userId, input),
    setItemQuantity: (userId: string, input: ItemRef & { quantity: number }) =>
      setItemQuantity(ctx, userId, input),
    removeItem: (userId: string, ref: ItemRef) => removeItem(ctx, userId, ref),
    clearCart: (userId: string) => clearCart(ctx, userId),
    switchRestaurant: (userId: string, input: AddItemInput) => switchRestaurant(ctx, userId, input),

    // Checkout.
    previewOrder: (userId: string) => previewOrder(ctx, userId),
    approveHighValueOrder: (userId: string, input: { confirmationId: unknown }) =>
      approveHighValueOrder(ctx, userId, input),
    placeOrder: (userId: string, input: PlaceOrderInput) => placeOrder(ctx, userId, input),

    // Orders.
    trackOrder: (userId: string, orderId: string) => trackOrder(ctx, userId, orderId),
    listOrders: (userId: string, options?: { limit?: number }) => listOrders(ctx, userId, options),
    cancelOrder: (userId: string, orderId: string, options?: { reason?: string }) =>
      cancelOrder(ctx, userId, orderId, options),

    /**
     * SYSTEM operations for local development and evaluation only. Not
     * user-scoped: never expose them to end users or MCP clients.
     */
    simulator: {
      advanceOrder: (orderId: string) => advanceSimulatedOrder(ctx, orderId),
      syncOrderToTime: (orderId: string, at: Date) => syncSimulatedOrder(ctx, orderId, at),
      transitionOrder: (orderId: string, to: OrderStatus, note?: string) =>
        transitionOrder(ctx, orderId, to, note),
    },
  };
}

export type CommerceService = ReturnType<typeof createCommerceService>;
