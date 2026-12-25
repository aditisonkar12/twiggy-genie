import type { CartView } from '../types';

/**
 * Chooses which cart view to show. The backend's `version` increases with
 * every change, so an older response (e.g. a slow GET that raced a PATCH)
 * never overwrites a newer one. A different cartId (new user) always wins.
 */
export function newerCart(current: CartView | null, incoming: CartView): CartView {
  if (!current || current.cartId !== incoming.cartId) return incoming;
  return incoming.version >= current.version ? incoming : current;
}
