'use client';

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { ApiError, api } from '../client/http';
import type { CartView } from '../types';
import { newerCart } from './reconcile';

/*
 * The cart panel's view of the user's BACKEND cart. Every change goes to the
 * API, and the panel shows the cart view the API returns; after a Genie tool
 * call or any reply the cart is re-read. Frontend state is never the source of
 * truth. Mutations are serialized (one at a time).
 */

export interface CartConflict {
  dishId: string;
  restaurantId?: string;
  quantity: number;
  message: string;
}

interface CartContextValue {
  cart: CartView | null;
  loading: boolean;
  error: string | null;
  pending: boolean;
  /**
   * Successful edits made through the panel (not through Genie). A preview shown
   * before a panel edit no longer matches the cart: Genie does not know about the
   * edit, so the UI marks such previews stale (the backend would refuse them too).
   */
  changeCount: number;
  refresh: () => Promise<void>;
  setQuantity: (itemId: string, quantity: number) => Promise<void>;
  removeItem: (itemId: string) => Promise<void>;
  clearCart: () => Promise<void>;
  addDish: (
    dishId: string,
    restaurantId?: string,
  ) => Promise<{ ok: true } | { ok: false; conflict?: CartConflict; error?: ApiError }>;
  switchRestaurant: (conflict: CartConflict) => Promise<void>;
  /** Last mutation error (shown in the panel). */
  mutationError: string | null;
  clearMutationError: () => void;
}

const CartContext = createContext<CartContextValue | null>(null);

export function CartProvider({ children }: { children: ReactNode }) {
  const [cart, setCart] = useState<CartView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [changeCount, setChangeCount] = useState(0);
  const accept = useCallback((view: CartView) => {
    setCart((current) => newerCart(current, view));
  }, []);

  const refresh = useCallback(async () => {
    try {
      accept(await api<CartView>('cart'));
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load your cart.');
    } finally {
      setLoading(false);
    }
  }, [accept]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const mutate = useCallback(
    async (run: () => Promise<CartView>): Promise<ApiError | null> => {
      setPending(true);
      setMutationError(null);
      try {
        accept(await run());
        setChangeCount((c) => c + 1);
        return null;
      } catch (e) {
        const err =
          e instanceof ApiError
            ? e
            : new ApiError(0, 'NETWORK_ERROR', 'Could not update the cart.');
        setMutationError(err.message);
        // Re-read: the backend state is the truth after any failure.
        await refresh();
        return err;
      } finally {
        setPending(false);
      }
    },
    [accept, refresh],
  );

  const value = useMemo<CartContextValue>(
    () => ({
      cart,
      loading,
      error,
      pending,
      changeCount,
      refresh,
      mutationError,
      clearMutationError: () => setMutationError(null),
      setQuantity: async (itemId, quantity) => {
        await mutate(() =>
          api<CartView>(`cart/items/${itemId}`, { method: 'PATCH', body: { quantity } }),
        );
      },
      removeItem: async (itemId) => {
        await mutate(() => api<CartView>(`cart/items/${itemId}`, { method: 'DELETE' }));
      },
      clearCart: async () => {
        await mutate(() => api<CartView>('cart', { method: 'DELETE' }));
      },
      addDish: async (dishId, restaurantId) => {
        setPending(true);
        setMutationError(null);
        try {
          accept(
            await api<CartView>('cart/items', {
              method: 'POST',
              body: { dishId, quantity: 1, ...(restaurantId ? { restaurantId } : {}) },
            }),
          );
          setChangeCount((c) => c + 1);
          return { ok: true } as const;
        } catch (e) {
          const err =
            e instanceof ApiError ? e : new ApiError(0, 'NETWORK_ERROR', 'Could not add the dish.');
          if (err.code === 'CART_RESTAURANT_CONFLICT') {
            return {
              ok: false,
              conflict: {
                dishId,
                quantity: 1,
                message: err.message,
                ...(restaurantId ? { restaurantId } : {}),
              },
            } as const;
          }
          setMutationError(err.message);
          void refresh();
          return { ok: false, error: err } as const;
        } finally {
          setPending(false);
        }
      },
      switchRestaurant: async (conflict) => {
        await mutate(() =>
          api<CartView>('cart/switch-restaurant', {
            method: 'POST',
            body: {
              dishId: conflict.dishId,
              quantity: conflict.quantity,
              ...(conflict.restaurantId ? { restaurantId: conflict.restaurantId } : {}),
            },
          }),
        );
      },
    }),
    [cart, loading, error, pending, changeCount, refresh, mutationError, mutate, accept],
  );

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart(): CartContextValue {
  const value = useContext(CartContext);
  if (!value) throw new Error('useCart must be used inside <CartProvider>');
  return value;
}
