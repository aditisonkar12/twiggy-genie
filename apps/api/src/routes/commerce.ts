import { rupeesToPaise } from '@twiggy/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../deps.js';
import { apiError, parseInput, unwrap } from '../errors.js';
import { userId } from './account.js';

/*
 * Thin REST adapters over the Phase 4 commerce service. No business rules
 * live here: every route takes the user from request.auth (never from input),
 * validates the request shape, calls the service, and maps its error code.
 * Bodies are .strict(): client-supplied prices, totals, user IDs or statuses
 * are rejected, not ignored. The lifecycle simulator is NOT exposed.
 */

const Rupees = z.union([z.number(), z.string().regex(/^\d+(\.\d{1,2})?$/)]).transform((v, ctx) => {
  try {
    return rupeesToPaise(v);
  } catch {
    ctx.addIssue({
      code: 'custom',
      message: 'must be a positive rupee amount with at most 2 decimals',
    });
    return z.NEVER;
  }
});
const csv = z
  .union([z.string(), z.array(z.string())])
  .transform((v) => (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean));
const intParam = z.coerce.number().int();
const boolParam = z.enum(['true', 'false']).transform((v) => v === 'true');

const SearchQuery = z
  .object({
    city: z.string().optional(),
    cuisine: z.string().optional(),
    q: z.string().optional(),
    diet: z.string().optional(),
    allergens: csv.optional(),
    maxBudget: Rupees.optional(),
    maxPriceBand: intParam.optional(),
    minRating: z.coerce.number().optional(),
    maxEtaMinutes: intParam.optional(),
    limit: intParam.optional(),
    offset: intParam.optional(),
  })
  .strict();

const MenuQuery = z
  .object({
    maxPrice: Rupees.optional(),
    maxSpiceLevel: intParam.optional(),
    onlyEligible: boolParam.optional(),
  })
  .strict();

const RestaurantParams = z.object({ restaurantId: z.string().max(20) });
const ItemParams = z.object({ itemId: z.string().max(64) });
const OrderParams = z.object({ orderId: z.string().max(64) });

const AddItemBody = z
  .object({
    dishId: z.string().max(20),
    quantity: z.number().optional(),
    restaurantId: z.string().max(20).optional(),
  })
  .strict();
const QuantityBody = z.object({ quantity: z.number() }).strict();
const EmptyBody = z.object({}).strict();
const ConfirmationBody = z.object({ confirmationId: z.string().max(200) }).strict();
const PlaceOrderBody = z
  .object({ confirmationId: z.string().max(200), idempotencyKey: z.string().max(200).optional() })
  .strict();
const CancelBody = z.object({ reason: z.string().max(200).optional() }).strict();
const ListQuery = z.object({ limit: intParam.optional() }).strict();

const defined = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

export async function commerceRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const svc = deps.commerce;
  const params = <S extends z.ZodType>(schema: S, request: FastifyRequest) =>
    parseInput(schema, request.params);

  // --- Discovery ------------------------------------------------------------
  app.get('/api/v1/restaurants', async (request) => {
    const q = parseInput(SearchQuery, request.query, 'INVALID_FILTERS');
    return unwrap(
      await svc.searchRestaurants(
        userId(request),
        defined({
          city: q.city,
          cuisine: q.cuisine,
          query: q.q,
          diet: q.diet,
          allergens: q.allergens,
          maxPricePaise: q.maxBudget,
          maxPriceBand: q.maxPriceBand,
          minRating: q.minRating,
          maxEtaMinutes: q.maxEtaMinutes,
          limit: q.limit,
          offset: q.offset,
        }) as never,
      ),
    );
  });

  app.get('/api/v1/restaurants/:restaurantId', async (request) => {
    const { restaurantId } = params(RestaurantParams, request);
    return unwrap(await svc.getRestaurant(userId(request), restaurantId));
  });

  app.get('/api/v1/restaurants/:restaurantId/menu', async (request) => {
    const { restaurantId } = params(RestaurantParams, request);
    const q = parseInput(MenuQuery, request.query, 'INVALID_FILTERS');
    return unwrap(
      await svc.getMenu(
        userId(request),
        restaurantId,
        defined({
          maxPricePaise: q.maxPrice,
          maxSpiceLevel: q.maxSpiceLevel,
          onlyEligible: q.onlyEligible,
        }),
      ),
    );
  });

  // --- Cart -----------------------------------------------------------------
  app.get('/api/v1/cart', async (request) => unwrap(await svc.viewCart(userId(request))));

  /** Adds (increments) a dish. */
  app.post('/api/v1/cart/items', async (request) => {
    const body = parseInput(AddItemBody, request.body);
    return unwrap(await svc.addItem(userId(request), defined(body) as { dishId: string }));
  });

  /** Sets a line to exactly `quantity`. */
  app.patch('/api/v1/cart/items/:itemId', async (request) => {
    const { itemId } = params(ItemParams, request);
    const { quantity } = parseInput(QuantityBody, request.body);
    return unwrap(await svc.setItemQuantity(userId(request), { itemId, quantity }));
  });

  app.delete('/api/v1/cart/items/:itemId', async (request) => {
    const { itemId } = params(ItemParams, request);
    return unwrap(await svc.removeItem(userId(request), { itemId }));
  });

  app.delete('/api/v1/cart', async (request) => unwrap(await svc.clearCart(userId(request))));

  /** Explicit, user-confirmed switch: replaces the cart with this dish. */
  app.post('/api/v1/cart/switch-restaurant', async (request) => {
    const body = parseInput(AddItemBody, request.body);
    return unwrap(await svc.switchRestaurant(userId(request), defined(body) as { dishId: string }));
  });

  // --- Checkout -------------------------------------------------------------
  app.post('/api/v1/orders/preview', async (request) => {
    parseInput(EmptyBody, request.body);
    return unwrap(await svc.previewOrder(userId(request)));
  });

  /** Records the user's explicit approval of a > ₹2,000 order on that confirmation. */
  app.post('/api/v1/orders/approve-high-value', async (request) => {
    const body = parseInput(ConfirmationBody, request.body);
    return unwrap(await svc.approveHighValueOrder(userId(request), body));
  });

  /** Idempotency key may come from the body or the Idempotency-Key header. */
  app.post('/api/v1/orders', async (request, reply) => {
    const body = parseInput(PlaceOrderBody, request.body);
    const header = request.headers['idempotency-key'];
    const headerKey = typeof header === 'string' ? header : undefined;
    if (body.idempotencyKey && headerKey && body.idempotencyKey !== headerKey) {
      throw apiError('VALIDATION_ERROR', 'Idempotency key in the header and body differ.');
    }
    const order = unwrap(
      await svc.placeOrder(userId(request), {
        confirmationId: body.confirmationId,
        ...((body.idempotencyKey ?? headerKey)
          ? { idempotencyKey: body.idempotencyKey ?? headerKey }
          : {}),
      }),
    );
    return reply.code(order.replayed ? 200 : 201).send(order);
  });

  // --- Orders ---------------------------------------------------------------
  app.get('/api/v1/orders', async (request) => {
    const q = parseInput(ListQuery, request.query);
    return { orders: unwrap(await svc.listOrders(userId(request), defined(q))) };
  });

  const track = async (request: FastifyRequest) => {
    const { orderId } = params(OrderParams, request);
    return unwrap(await svc.trackOrder(userId(request), orderId));
  };
  app.get('/api/v1/orders/:orderId', track);
  app.get('/api/v1/orders/:orderId/track', track);

  app.post('/api/v1/orders/:orderId/cancel', async (request) => {
    const { orderId } = params(OrderParams, request);
    const body = parseInput(CancelBody, request.body);
    return unwrap(await svc.cancelOrder(userId(request), orderId, defined(body)));
  });
}
