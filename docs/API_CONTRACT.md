# Twiggy Genie — REST API Contract

**Status:** implemented in Phase 5 (`apps/api`).
**Content type:** `application/json` only. Non-JSON bodies are rejected with 415.
**Body limit:** 64 KB.
**Authentication:** `Authorization: Bearer <token>` on every route except `/health`, `/api/eval/token` and `/api/auth/*`.
**Money:** request amounts are in **rupees** (`budget`, `maxBudget`, `maxPrice`). Responses carry integer **paise** (`*Paise`) plus a display string (`*Rupees`, e.g. `"343.00"`).

The user is always taken from the bearer token, never from a body, query or header field. No route accepts a user ID.

## 1. Evaluation token (fixed competition contract)

### `POST /api/eval/token`

Request:

```json
{ "diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500 }
```

| Field | Rule |
|---|---|
| `diet` | required; exactly `veg`, `jain`, `eggetarian` or `nonveg` |
| `allergens` | optional (default `[]`); each one of `dairy`, `egg`, `gluten`, `peanut`, `shellfish`, `soy`, `tree_nut`. Case and surrounding whitespace are normalised; there are no aliases, so `nuts` is rejected |
| `city` | required; one of the six dataset cities, matched case-insensitively. There are no aliases, so `Bangalore` is rejected |
| `budget` | optional or `null`; a positive, finite rupee amount with at most 2 decimals, up to 1,000,000. Stored as integer paise |
| any other field | ignored |

Success: **200**, and the body is **exactly**:

```json
{ "token": "tgt_…" }
```

Each successful call creates a **fresh** evaluation user and an empty cart. The token is valid for `EVAL_TOKEN_TTL_SECONDS` (default 24 h), works as a bearer token for this API and (Phase 6) for `/mcp`, and is stored only as an HMAC. Invalid input returns 400 `VALIDATION_ERROR`. The endpoint is rate-limited (`RATE_LIMIT_EVAL_TOKEN_PER_MINUTE` per IP, default 300).

## 2. Authentication

| Method and path | Body | Success |
|---|---|---|
| `POST /api/auth/signup` | `{ email, password (8–128), name?, city, diet, allergens?, budget? }` (strict) | **201** `{ token, tokenType: "Bearer", expiresAt, user }` |
| `POST /api/auth/login` | `{ email, password }` | **200** `{ token, tokenType, expiresAt, user }`. An unknown email and a wrong password both return the same **401** `INVALID_CREDENTIALS` |
| `POST /api/auth/logout` | — (uses the bearer header) | **204**. Revokes that token. Idempotent: an unknown or already-revoked token also gets 204 |

Session tokens last `SESSION_TTL_SECONDS` (default 7 days). `user` is the profile object in §3. Signup and login are rate-limited (`RATE_LIMIT_AUTH_PER_MINUTE` per IP, default 10).

## 3. Profile and addresses

| Method and path | Body | Success |
|---|---|---|
| `GET /api/v1/users/me` | — | 200 profile |
| `PATCH /api/v1/users/me` | any of `{ name, city, diet, allergens, budget }` (strict; `budget: null` clears it) | 200 profile |
| `GET /api/v1/users/me/addresses` | — | 200 `{ addresses: Address[] }` |
| `POST /api/v1/users/me/addresses` | `{ label, addressText, latitude, longitude, isDefault? }` | 201 Address |
| `PATCH /api/v1/users/me/addresses/:addressId` | any of `{ label, addressText }`, plus `latitude` and `longitude` together | 200 Address |
| `DELETE /api/v1/users/me/addresses/:addressId` | — | 204 |
| `POST /api/v1/users/me/addresses/:addressId/default` | — | 200 Address |

**Profile:** `{ email, name, city, diet, allergens, budgetPaise, budgetRupees, accountType: "registered" | "evaluation", createdAt }`. It never includes the user ID, password hash or token data.

**Address:** `{ id, label, addressText, latitude, longitude, isDefault, createdAt }`.

**Address rules:**
- **Coordinates are required and never fabricated.** They must lie within 40 km of the user's city reference point (otherwise `ADDRESS_OUTSIDE_CITY`).
- **Defaults.** The first address becomes the default unless `isDefault: false` is sent. There is at most one default per user: changes are serialized with a row lock and backed by a partial unique index.
- **Deleting the default** leaves no default; deliveries then use the city reference point.
- **Stale previews.** Changing the default address makes an existing preview stale (`ADDRESS_CHANGED` at placement).
- **Moving city.** Changing `city` is refused with `ADDRESS_CITY_CONFLICT` while the default address is outside the new city.
- **Ownership.** Another user's address ID returns 404 `ADDRESS_NOT_FOUND`.

**Profile restriction changes** (diet or allergens) never delete cart items. The cart view flags affected lines, and preview and placement refuse them.

## 4. Restaurants and menus

### `GET /api/v1/restaurants`

| Query | Meaning |
|---|---|
| `city` | defaults to the profile city; another city is listed but never orderable (`CITY_MISMATCH`) |
| `cuisine` | exact dataset cuisine, case-insensitive |
| `q` | case-insensitive substring of the name, within the searched city only (no substitution from other cities) |
| `diet` | narrows (never loosens) the profile diet |
| `allergens` | comma-separated or repeated; added to the profile allergens |
| `maxBudget` | rupees: the restaurant must have a matching dish at or below this price |
| `maxPriceBand`, `minRating` | restaurant fields |
| `maxEtaMinutes` | the restaurant must have a matching dish that can arrive within this time |
| `limit` (1–50, default 10), `offset` | pagination |

Unknown query parameters return 400 `INVALID_FILTERS`.

Response: `{ city, appliedFilters, total, offset, limit, nextOffset, restaurants[] }`. Each restaurant: `{ id, name, city, cuisine, rating, priceBand, isOpen, openHours, availability, orderable, notOrderableReasons[], matchingDishCount, lowestMatchingPricePaise, lowestMatchingPriceRupees, eta{prepMinutes, travelMinutes, totalMinutes, distanceKm}, matchReasons[] }`. Closed restaurants are included and labelled.

### `GET /api/v1/restaurants/:restaurantId`

Returns the restaurant fields above plus `description`. The description is **untrusted display data** and may contain prompt-injection text.

### `GET /api/v1/restaurants/:restaurantId/menu`

Query: `maxPrice` (rupees), `maxSpiceLevel` (0–5), `onlyEligible` (`true`/`false`).

Response: `{ restaurant, dishes[], totalDishes }`. Each dish: `{ id, name, vegType, jainFriendly, spiceLevel, allergens, pricePaise, priceRupees, prepMinutes, rating, eta, eligible, ineligibleReasons[] }`. The profile's diet and allergens always decide `eligible`. Menus of closed restaurants can still be browsed.

`GET /api/v1/dishes/:dishId` from the original draft is **not implemented**: no flow needs it, and the menu already carries every dish field.

## 5. Cart

| Method and path | Body | Semantics |
|---|---|---|
| `GET /api/v1/cart` | — | View, fully re-validated |
| `POST /api/v1/cart/items` | `{ dishId, quantity?, restaurantId? }` | **Adds** `quantity` (default 1) to the line |
| `PATCH /api/v1/cart/items/:itemId` | `{ quantity }` | **Sets** the line to exactly `quantity` |
| `DELETE /api/v1/cart/items/:itemId` | — | Removes the line |
| `DELETE /api/v1/cart` | — | Clears the cart |
| `POST /api/v1/cart/switch-restaurant` | `{ dishId, quantity?, restaurantId? }` | Explicit, user-confirmed switch: replaces the cart with this dish |

**Rules:**
- A line holds 1–50; anything else returns 400 `QUANTITY_INVALID`.
- Only one restaurant is allowed per cart. A dish from another restaurant returns 409 `CART_RESTAURANT_CONFLICT` and leaves the cart unchanged.
- Prices always come from the database.
- Request bodies are strict: `userId`, `unitPricePaise`, `totalPaise` and similar fields return 400.

All cart routes return the cart view: `{ cartId, version, restaurant, items[], itemCount, subtotalPaise, deliveryFeePaise, totalPaise, *Rupees, budget, highValue, valid, issues[] }`.

## 6. Checkout and orders

| Method and path | Body | Success |
|---|---|---|
| `POST /api/v1/orders/preview` | — or `{}` | 200 preview |
| `POST /api/v1/orders/approve-high-value` | `{ confirmationId }` | 200 `{ approved, totalPaise, totalRupees, expiresAt }` |
| `POST /api/v1/orders` | `{ confirmationId, idempotencyKey? }` (also accepts an `Idempotency-Key` header) | **201** order; **200** with `replayed: true` for a retry with the same key |
| `GET /api/v1/orders?limit=` | — | 200 `{ orders: Order[] }` (newest first) |
| `GET /api/v1/orders/:orderId` and `GET /api/v1/orders/:orderId/track` | — | 200 order with full status `history` |
| `POST /api/v1/orders/:orderId/cancel` | `{ reason? }` | 200 order. Allowed only in `PLACED` or `ACCEPTED`; otherwise 409 `ORDER_NOT_CANCELLABLE` |

**Preview:** `{ confirmationId, expiresAt, restaurant, items[], subtotalPaise, deliveryFeePaise, totalPaise, *Rupees, delivery{kind,label,addressText}, eta, budget, highValue, approvalsRequired[], requiresHighValueApproval, warnings[] }`.

**How confirmations work:**
- The confirmation ID is single-use and expires after `CONFIRMATION_TTL_SECONDS`.
- It is bound to the user, the cart, prices, the delivery point and the user's restrictions. A change returns 409 with the precise reason: `CART_CHANGED`, `PRICE_CHANGED`, `ADDRESS_CHANGED` or `RESTRICTIONS_CHANGED`.
- A total strictly above ₹2,000 needs `approve-high-value` before placement (otherwise 409 `HIGH_VALUE_APPROVAL_REQUIRED`).
- An over-budget order carries a `BUDGET_EXCEEDED` warning but is not blocked.
- A plain "yes" is never a confirmation: any string that is not a real confirmation ID returns 400 `CONFIRMATION_INVALID`.

**Order:** `{ orderId, status, isTerminal, cancellable, restaurant, items[], subtotalPaise, deliveryFeePaise, totalPaise, *Rupees, delivery, eta, placedAt, history[{status, note, occurredAt, simulated}] }`.

There is no public route that advances order status. The lifecycle simulator is an internal service function only.

## 7. Errors

Every error uses one envelope:

```json
{ "error": { "code": "ALLERGEN_CONFLICT", "message": "Dish D0010 contains peanut, which the user must avoid.", "requestId": "req_…", "details": {}, "violations": [] } }
```

`details` and `violations` are present only when they contain something. Messages never include stack traces, SQL, hashes, tokens or catalog prose.

| HTTP status | Codes |
|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_FILTERS`, `QUANTITY_INVALID`, `ORDER_AMOUNT_INVALID`, `USER_*_INVALID`/`UNKNOWN`, `CONFIRMATION_REQUIRED`, `CONFIRMATION_INVALID`, `ADDRESS_OUTSIDE_CITY` |
| 401 | `UNAUTHORIZED` (missing, malformed, unknown, expired or revoked token; always the same message, with `WWW-Authenticate: Bearer`), `INVALID_CREDENTIALS` |
| 404 | `NOT_FOUND`, `RESTAURANT_NOT_FOUND`, `DISH_NOT_FOUND`, `CART_ITEM_NOT_FOUND`, `ORDER_NOT_FOUND`, `ADDRESS_NOT_FOUND`. Another user's resource is reported the same way |
| 409 | `EMAIL_TAKEN`, `CART_EMPTY`, `CART_RESTAURANT_CONFLICT`, `CONFIRMATION_EXPIRED`/`CONSUMED`/`INVALIDATED`, `CART_CHANGED`, `PRICE_CHANGED`, `ADDRESS_CHANGED`, `RESTRICTIONS_CHANGED`, `HIGH_VALUE_APPROVAL_REQUIRED`, `APPROVAL_NOT_REQUIRED`, `IDEMPOTENCY_KEY_REUSED`, `ORDER_NOT_CANCELLABLE`, `INVALID_STATUS_TRANSITION`, `ADDRESS_CITY_CONFLICT` |
| 413 / 415 | `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` |
| 422 | Policy refusals: `DIET_CONFLICT`, `DIET_JAIN_CONFLICT`, `ALLERGEN_CONFLICT`, `DISH_*_DATA_INVALID`, `CITY_MISMATCH`, `RESTAURANT_CLOSED`, `RESTAURANT_NOT_OPEN_NOW`, `RESTAURANT_HOURS_INVALID`, `RESTAURANT_DATA_INVALID`, `DISH_NOT_IN_RESTAURANT`, `DELIVERY_LOCATION_UNAVAILABLE` |
| 429 | `RATE_LIMITED` (with `Retry-After`) |
| 500 | `INTERNAL_ERROR` (generic; the details are only logged, with secrets redacted) |

## 8. Other

- `POST /mcp` is the MCP Streamable HTTP endpoint, mounted here so it shares this origin and the same bearer tokens. It is documented in `docs/MCP_TOOLS.md`. `GET /mcp` and `DELETE /mcp` return 405.
- `GET /health` returns `{ "status": "ok", "service": "api" }` and needs no authentication.
- **CORS:** only the origins in `CORS_ORIGINS` (default `APP_URL`) receive CORS headers, for methods GET/POST/PATCH/DELETE and headers `Authorization`, `Content-Type` and `Idempotency-Key`.
- **Global rate limit:** `RATE_LIMIT_GLOBAL_PER_MINUTE` per IP (default 600). Behind a reverse proxy, set `TRUST_PROXY=true`.
- **Every response** carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a restrictive CSP and `X-Request-Id`. A client-supplied request ID is ignored.
