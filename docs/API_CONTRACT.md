# Twiggy Genie --- REST API Contract

**Base path:** `/api`\
**Content type:** `application/json`\
**Authentication:** session cookie for web auth routes;
`Authorization: Bearer <token>` for evaluation/MCP identity where
applicable.

The routes below are the proposed application API. The evaluation token
route and its request/response fields are fixed by the competition
brief.

## 1. Evaluation token --- fixed contract

### `POST /api/eval/token`

Request:

``` json
{
  "diet": "veg",
  "allergens": ["peanut"],
  "city": "Bengaluru",
  "budget": 500
}
```

Allowed diet values: `veg`, `jain`, `eggetarian`, `nonveg`.

Success response:

``` json
{
  "token": "opaque-random-bearer-token"
}
```

Create a fresh evaluation user and empty cart for every successful
request. Do not return internal user IDs unless the competition contract
explicitly requires them. Persist a hash of the bearer token, not its
plaintext.

## 2. Authentication and profile

### `POST /api/auth/signup`

``` json
{"email":"person@example.com","password":"strong-password","name":"A User"}
```

Returns safe user profile and establishes a secure session.

### `POST /api/auth/login`

``` json
{"email":"person@example.com","password":"strong-password"}
```

### `POST /api/auth/logout`

Invalidates the session.

### `GET /api/v1/users/me`

Returns profile, saved addresses and preference settings.

### `PATCH /api/v1/users/me`

Allows validated updates to name, diet, allergens, city and default
budget. A change to a restriction invalidates outstanding order
confirmations.

### `POST /api/v1/users/me/addresses`

Create a saved address with validated coordinates.

## 3. Restaurant discovery and menu

### `GET /api/v1/restaurants`

Query parameters: `city`, `cuisine`, `diet`, `allergens`, `maxBudget`,
`maxEtaMinutes`, `minRating`, `openNow`, `limit`, `cursor`.

The authenticated profile is always applied as a baseline. Explicit
request filters may narrow results but must never relax profile
restrictions.

### `GET /api/v1/restaurants/:restaurantId`

Returns restaurant details and orderability status.

### `GET /api/v1/restaurants/:restaurantId/menu`

Optional query parameters: `maxPrice`, `maxSpiceLevel`, `diet`,
`allergens`.

### `GET /api/v1/dishes/:dishId`

Returns dish details, price, dietary metadata and allergen labels.

## 4. Cart

### `GET /api/v1/cart`

Returns current user's cart, items, version, subtotal and validation
warnings.

### `POST /api/v1/cart/items`

``` json
{"dishId":"D0001","quantity":2}
```

### `PATCH /api/v1/cart/items/:itemId`

``` json
{"quantity":3}
```

### `DELETE /api/v1/cart/items/:itemId`

Removes one item.

### `DELETE /api/v1/cart`

Clears the current user's cart.

Any cart mutation increments `Cart.version` and invalidates existing
confirmations. The initial implementation supports one restaurant per
cart; adding from another restaurant returns a clear conflict instead of
silently replacing items.

## 5. Preview, order and tracking

### `POST /api/v1/orders/preview`

``` json
{}
```

Example response:

``` json
{
  "items": [
    {"dishId":"D0001","name":"Example Dish","quantity":2,"unitPrice":180,"lineTotal":360}
  ],
  "subtotal":360,
  "deliveryFee":30,
  "total":390,
  "etaMinutes":35,
  "confirmationId":"opaque-single-use-id",
  "expiresAt":"2026-12-24T14:00:00.000Z",
  "additionalApprovalRequired":false
}
```

All monetary values should use integer paise in storage/API internals or
a documented decimal representation. The example uses rupee values for
readability only; choose one representation consistently and document
it.

### `POST /api/v1/orders`

``` json
{"confirmationId":"opaque-single-use-id","idempotencyKey":"client-generated-unique-key"}
```

The server validates the confirmation and atomically creates the order.
A plain `yes` from the LLM is not a substitute for a valid confirmation
record.

### `GET /api/v1/orders`

Returns the authenticated user's order history.

### `GET /api/v1/orders/:orderId`

Returns one order only if owned by the authenticated user.

### `GET /api/v1/orders/:orderId/track`

Returns current status and status history.

### `POST /api/v1/orders/:orderId/cancel`

Cancellation is allowed only for the owner and only while the order is
in a cancellable state.

## 6. Error envelope

Use a stable shape:

``` json
{
  "error": {
    "code": "ALLERGEN_CONFLICT",
    "message": "This dish cannot be added because it contains peanut.",
    "requestId": "req_..."
  }
}
```

Recommended codes: `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`,
`VALIDATION_ERROR`, `DIET_CONFLICT`, `ALLERGEN_CONFLICT`,
`BUDGET_EXCEEDED`, `RESTAURANT_CLOSED`, `RESTAURANT_NOT_OPEN_NOW`,
`CART_EMPTY`, `CART_RESTAURANT_CONFLICT`, `CONFIRMATION_REQUIRED`,
`CONFIRMATION_EXPIRED`, `CONFIRMATION_INVALIDATED`,
`CONFIRMATION_INVALID`, `ORDER_ALREADY_PLACED`, `ORDER_NOT_CANCELLABLE`,
`RATE_LIMITED`, `INTERNAL_ERROR`.

## 7. General contract rules

-   Validate all input with Zod at the boundary.
-   Derive user identity from a verified session or bearer token; never
    accept a caller-supplied user ID for ownership.
-   Return only fields needed by the client.
-   Paginate restaurant and order lists.
-   Use idempotency for order placement.
-   Recheck price, restaurant orderability, diet and allergens at
    preview and placement.
-   Never trust client-supplied subtotal, delivery fee, total, ETA or
    restaurant-open status.
