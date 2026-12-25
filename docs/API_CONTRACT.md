# Twiggy Genie — REST API Contract

**Status:** implemented in Phase 5 (`apps/api`). §9 is the Genie agent's chat API (Phase 7, `apps/agent`). §10 lists the web app's backend-for-frontend routes (Phase 8, `apps/web`).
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

There is no public route that advances order status. Status after `PLACED` is simulated (there is no real delivery partner): with `ORDER_LIFECYCLE_SIMULATION=on_read` (the default), an order advances one step every `ORDER_STATUS_STEP_SECONDS` (default 60) after placement, `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, and the steps are applied when the order is tracked (`GET /orders/:id`, `GET /orders/:id/track`), listed (`GET /orders`) or cancelled. Cancellation is judged on that current status. Simulated history entries have `simulated: true`. With `off`, orders stay `PLACED` unless cancelled. Response shapes are unchanged.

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

## 9. Genie agent API (`apps/agent`, Phase 7)

The agent is a separate service (`AGENT_URL`, default `http://localhost:4100`). It is the chat backend for the Genie web app. It uses the MCP server (`MCP_URL`) as its **only** commerce interface; it never reads or writes carts or orders itself.

### 9.1 Authentication

- Every route except `GET /health` needs `Authorization: Bearer <token>`: a login (session) token or an evaluation token from `POST /api/eval/token`. Verification is the shared `@twiggy/auth` implementation, identical to the REST API and MCP.
- Missing, malformed, unknown, expired and revoked tokens all get the same `401 UNAUTHORIZED` with `WWW-Authenticate: Bearer`.
- The user is **only** the token's user. A user ID in a body, query or header is never read; message bodies are strict, so a `userId` field is a `400`.
- For each message the agent opens a new MCP client with **the caller's own token** and closes it when the reply ends. MCP verifies the token again on every call.

### 9.2 Routes

| Method and path | Body | Success |
|---|---|---|
| `POST /v1/conversations` | none (ignored) | `201 { conversationId, createdAt }` |
| `GET /v1/conversations?limit=20` | | `200 { conversations: [{ conversationId, createdAt, updatedAt, title }] }`, newest first; `limit` 1–50; `title` is the first user message (80 chars) |
| `GET /v1/conversations/:id` | | `200 { conversationId, messages, state, inProgress }` (below) |
| `POST /v1/conversations/:id/messages` | `{ message, clientMessageId, approval? }` | `200`, `Content-Type: text/event-stream` (§9.4) |

**Conversation IDs** are UUIDs created by the server. A conversation that does not exist and one that belongs to another user both return `404 NOT_FOUND` ("Conversation not found."), so IDs cannot be probed.

**Message body** (strict JSON, at most 16 KiB):
- `message`: 1–2,000 characters after trimming.
- `clientMessageId`: 8–64 characters of `A-Z a-z 0-9 _ -`, generated by the client, unique per message. **Resending the same ID replays the stored reply** (§9.5).
- `approval` (optional): `{ confirmationId }`. The web app sends it **after** the user approved a > ₹2,000 order through `POST /api/v1/orders/approve-high-value`. It is only a hint; the backend checks that the approval was really recorded.

**`GET /v1/conversations/:id`:**
- `messages`: `user` (`text`, `clientMessageId`), `assistant` (`turnId`, `text`, tool call names, `status`/`errorCode` on the last record of a turn) and `tool` records (`name`, `ok`, `blocked`, `code` and a few facts such as `confirmationId`, `orderId`, totals). Raw tool output (catalog text) is never returned.
- `state.pendingPreview`: the latest preview if it is still usable (not stale, not expired): `confirmationId`, `totalPaise`, `totalRupees`, `requiresHighValueApproval`, `expiresAt`. The web app uses it to resume a pending high-value approval.
- `state.lastOrder`: `{ orderId, status }` as last reported by a tool.
- `inProgress`: a reply is being generated right now.

### 9.3 Errors before the stream starts

JSON envelope `{ "error": { "code", "message", "requestId" } }`:

| Status | Code |
|---|---|
| 400 | `VALIDATION_ERROR` (body, `clientMessageId`, `limit`, unknown fields) |
| 401 | `UNAUTHORIZED` |
| 404 | `NOT_FOUND` |
| 409 | `CONVERSATION_BUSY`: a reply is still streaming in this conversation (one at a time) |
| 413 | `PAYLOAD_TOO_LARGE` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` (send `application/json`) |
| 429 | `RATE_LIMITED` (`RATE_LIMIT_AGENT_PER_MINUTE` per IP) |
| 500 | `INTERNAL_ERROR` |

Once the stream has started, failures arrive as an `error` event followed by `message_end` (status `failed`).

### 9.4 Server-Sent Events

Headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-store, no-transform`, `X-Accel-Buffering: no`, `X-Request-Id`, and the CORS headers for an allowed origin. Each event is:

```
id: <1, 2, 3 … within this response>
event: <type>
data: <one line of JSON>
```

Events of one reply are strictly ordered. `message_start` is always first and `message_end` always last. A tool's `tool_call_start` always precedes its `tool_call_result` or `tool_call_blocked`.

| Event | Data | When |
|---|---|---|
| `message_start` | `{ conversationId, turnId, replayed }` | first |
| `text_delta` | `{ text }` | streamed assistant text; concatenated, it is the visible reply |
| `tool_call_start` | `{ toolCallId, name, input }` | the model asked for a tool (arguments as proposed) |
| `tool_call_result` | `{ toolCallId, name, ok, data?, error?: { code, message } }` | the MCP call finished. `data` is the tool's structured output (success only) |
| `tool_call_blocked` | `{ toolCallId, name, code, message }` | the agent's safety policy refused the call; MCP was **not** called. Codes: `PREVIEW_REQUIRED`, `PREVIEW_STALE`, `PREVIEW_EXPIRED`, `CONFIRMATION_MISMATCH`, `CONFIRMATION_NOT_GIVEN`, `HIGH_VALUE_APPROVAL_PENDING`, `CANCEL_NOT_REQUESTED`, `SWITCH_NOT_CONFIRMED`, `DUPLICATE_CALL` |
| `preview_ready` | `{ confirmationId, totalPaise, totalRupees, expiresAt, requiresHighValueApproval }` | `preview_order` succeeded |
| `approval_required` | `{ reason: "HIGH_VALUE_ORDER", confirmationId, totalPaise, totalRupees, thresholdRupees: "2000.00", expiresAt, approve: { method: "POST", path: "/api/v1/orders/approve-high-value", body: { confirmationId } } }` | a > ₹2,000 preview, or an attempt to place one without approval |
| `clarification_required` | `{ question }` | the reply ends with a question for the user |
| `order_completed` | `{ orderId, status, totalRupees }` | `place_order` **succeeded** (never otherwise) |
| `error` | `{ code, message }` | the reply failed: `LLM_AUTH`, `LLM_RATE_LIMITED`, `LLM_TIMEOUT`, `LLM_UNAVAILABLE`, `LLM_BAD_RESPONSE`, `MCP_UNAVAILABLE`, `AGENT_STEP_LIMIT`, `INTERNAL_ERROR`. Messages are generic |
| `message_end` | `{ turnId, status }` | last. `completed`, `failed`, `cancelled` or `replayed` |

Payloads never contain tokens, hashes, user IDs, stack traces or model reasoning, and never raw catalog text (only the structured `data`).

### 9.5 Retries, reconnects and cancellation

- **Retry / reconnect:** resend the message with the **same `clientMessageId`**. The stored reply is replayed (`message_start.replayed: true`, the final text in one `text_delta`, `order_completed` if an order was placed, `message_end` status `replayed`). The model and the tools are **not** run again, so a retry can never repeat a cart change or place a second order. Use `GET /v1/conversations/:id` to catch up if the stream was lost. `Last-Event-ID` is not used for partial resume.
- **Client disconnect** cancels the reply: the current model call is aborted and the turn is stored with status `cancelled`. A state-changing tool call that has already started (`add_to_cart`, `preview_order`, `place_order`, `cancel_order`) is allowed to finish, and its result is stored, so the outcome is never unknown.
- One reply at a time per conversation (`409 CONVERSATION_BUSY`). The lock is per agent process.

### 9.6 Other

- `GET /health` returns `{ "status": "ok", "service": "agent" }` without authentication.
- CORS: only `CORS_ORIGINS` (default `APP_URL`), methods GET/POST, headers `Authorization`, `Content-Type`, `Last-Event-ID`; `X-Request-Id` is exposed.
- Every JSON response carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.

## 10. Web app backend-for-frontend (`apps/web`, Phase 8)

The Genie web app's browser code calls only these same-origin routes on the web server. They add no business rules: they forward to §2–§9 unchanged, moving the bearer token between an HttpOnly cookie and the `Authorization` header. External clients and evaluators use the API, MCP and agent directly; these routes are for the web app.

| Route | Behaviour |
|---|---|
| `POST /bff/auth/login`, `POST /bff/auth/signup` | Forward the JSON body to `/api/auth/login` / `/api/auth/signup`. On success: `Set-Cookie: genie_session=<token>; Path=/; HttpOnly; SameSite=Strict[; Secure]; Expires=<expiresAt>` and the API's body **without** `token`/`tokenType`, plus `authenticated: true` (200 / 201). Failures: the API's status and error envelope, no cookie |
| `POST /bff/auth/eval` | Forwards to `POST /api/eval/token` (§1, unchanged); sets the cookie (session cookie, no `Expires`); body `{ "authenticated": true }` |
| `POST /bff/auth/logout` | Calls `POST /api/auth/logout` with the cookie's token (best effort) and always clears the cookie. 204 |
| `GET/POST/PATCH/DELETE /bff/api/<path>` | Forwards to `API_URL/api/v1/<path>` with the query string. Only these are allowed (others: 404 `NOT_FOUND`, nothing forwarded): `users/me` (GET, PATCH), `users/me/addresses` (GET, POST), `users/me/addresses/:id` (PATCH, DELETE), `users/me/addresses/:id/default` (POST), `restaurants`, `restaurants/:id`, `restaurants/:id/menu` (GET), `cart` (GET, DELETE), `cart/items` (POST), `cart/items/:id` (PATCH, DELETE), `cart/switch-restaurant` (POST), `orders/approve-high-value` (POST), `orders`, `orders/:id`, `orders/:id/track` (GET), `orders/:id/cancel` (POST). **Not allowed:** `orders/preview` and `orders` (POST): previews and placement go through Genie |
| `GET/POST /bff/agent/<path>` | Forwards to `AGENT_URL/v1/<path>`: `conversations` (GET, POST), `conversations/:id` (GET), `conversations/:id/messages` (POST; the SSE response is streamed through with `Cache-Control: no-cache, no-store, no-transform` and `X-Accel-Buffering: no`) |

Rules for every BFF route:
- No session cookie: 401 `UNAUTHORIZED` (nothing forwarded). An upstream 401 also clears the cookie.
- `POST`/`PATCH`/`DELETE` require an `Origin` header naming this server; otherwise 403 `FORBIDDEN`.
- Upstream unreachable: 502 `UPSTREAM_UNAVAILABLE` (no internal details). Client disconnect aborts the upstream request.
- Responses carry `Cache-Control: no-store` and only these upstream headers: `Content-Type`, `Retry-After`, `X-Request-Id`.
