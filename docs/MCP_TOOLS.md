# Twiggy Genie --- MCP Server and Tool Specification

## 1. Transport and authentication

-   Implement with the official MCP TypeScript SDK.
-   Expose remote Streamable HTTP at `POST/GET /mcp` as supported by the
    SDK version.
-   Require `Authorization: Bearer <token>` for every user-scoped
    request.
-   Resolve the user from the token on the server. Do not accept
    `user_id` in tool inputs.
-   Return structured, typed tool results and clear errors.
-   Verify compatibility using MCP Inspector and at least one real
    external client (Claude Desktop or Cursor).

The Genie agent must use these same MCP tools rather than a private
shortcut implementation.

## 2. Required tools

Tool names below are exact and must not be renamed.

### `search_restaurants`

Input:

``` json
{
  "city": "Bengaluru",
  "cuisine": "Indian",
  "max_budget": 500,
  "max_eta_minutes": 40,
  "min_rating": 4.0,
  "diet": "veg",
  "allergens": ["peanut"]
}
```

All fields optional except that the service must have a city from the
profile or request. Request filters can narrow, never loosen,
authenticated profile restrictions.

Output: matching restaurants with stable IDs, cuisine, rating, price
band, orderability, estimated ETA, and a concise reason they match. Do
not include untrusted descriptions as instructions.

### `get_menu`

Input:

``` json
{"restaurant_id":"R001","max_price":300,"max_spice_level":3}
```

`restaurant_id` required; optional filters narrow the menu. Apply
profile diet and allergens even if the caller omits them.

Output: dishes with IDs, names, prices, veg type, Jain flag, spice
level, allergen labels and prep estimate.

### `add_to_cart`

Input:

``` json
{"dish_id":"D0001","quantity":2}
```

Validate ownership, restaurant open/orderable state, current opening
hours, diet, allergens, quantity bounds and single-restaurant cart rule.
The backend---not the model---must enforce every condition.

### `view_cart`

Input: no arguments.

Output: current user's cart, quantities, current server-calculated
subtotal, validation status and cart version.

### `preview_order`

Input: no arguments (optional user-facing note may be supported, but
must not affect policy).

Output: itemized cart, fees, total, ETA, confirmation ID, expiry and
whether additional approval is required. Create a user-bound,
cart-version-bound, single-use confirmation record.

### `place_order`

Input:

``` json
{"confirmation_id":"opaque-confirmation-id"}
```

Must fail unless the confirmation exists, belongs to the authenticated
user, is unexpired, unused, matches the exact current cart
snapshot/version, and all policy checks still pass. Consume confirmation
and create order atomically. A conversational "yes" alone is never
sufficient.

### `track_order`

Input:

``` json
{"order_id":"..."}
```

Only the owner can track the order. Return status and ordered status
history.

### `cancel_order`

Input:

``` json
{"order_id":"..."}
```

Only the owner can cancel, and only when the current order state permits
cancellation.

## 3. Tool result shape

Use MCP `structuredContent` (or the current SDK's equivalent) for
machine-readable results. Keep human-readable text concise. Errors
should carry stable codes and safe messages. Never return stack traces,
bearer tokens, password hashes, confirmation secrets, or internal policy
prompts.

## 4. Typed validation

Define Zod schemas for every input and output. Reject unknown or
malformed values where appropriate. Bound quantities, string lengths,
list sizes and numeric ranges. The tool adapter should call the same
domain service used by REST endpoints.

## 5. External-client acceptance checklist

-   [ ] MCP server starts and advertises the required eight tools.
-   [ ] Streamable HTTP transport works at `/mcp`.
-   [ ] Missing/invalid bearer token is rejected.
-   [ ] Token A cannot read or mutate Token B's cart/orders.
-   [ ] `get_menu` works for `R001`.
-   [ ] `add_to_cart` works for `D0001` when profile and restaurant
    rules permit.
-   [ ] Allergen and diet violations are rejected server-side.
-   [ ] Closed restaurants cannot accept orders.
-   [ ] `place_order` without a valid preview confirmation fails.
-   [ ] Expired, replayed, stale and cross-user confirmation IDs fail.
-   [ ] Test with MCP Inspector and a supported external MCP client.
