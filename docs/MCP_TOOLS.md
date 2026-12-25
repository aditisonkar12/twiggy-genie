# Twiggy Genie — MCP Server and Tools

**Status:** implemented in Phase 6 (`apps/mcp-server`). SDK: official `@modelcontextprotocol/sdk` **1.32.2**.

## 1. Endpoint and transport

| | |
|---|---|
| Endpoint | `POST /mcp` on the REST API origin (`MCP_URL`, default `http://localhost:4000/mcp`). The standalone server serves the same endpoint on `MCP_PORT` (default `http://localhost:4001/mcp`) |
| Transport | **Streamable HTTP**, stateless, JSON responses (`enableJsonResponse`). Clients must send `Accept: application/json, text/event-stream` and `Content-Type: application/json` |
| Sessions | None. Every POST is authenticated and served by a fresh server instance, and no `Mcp-Session-Id` is issued. `GET /mcp` and `DELETE /mcp` return **405** (`Allow: POST`) |
| Auth | `Authorization: Bearer <token>` on **every** request (including `initialize`). Missing, malformed, unknown, expired or revoked tokens all get **401** with `WWW-Authenticate: Bearer` and the JSON-RPC error `-32001` |
| Tokens | Evaluation tokens from `POST /api/eval/token` and login or signup tokens from `/api/auth/*`. They are verified by `@twiggy/auth`, the same code the REST API uses |
| OAuth | **Not implemented.** A client that reacts to the 401 by starting OAuth discovery must instead be configured to send the bearer header (§5) |

The API mount and the standalone server call the same `registerMcpEndpoint` function and expose byte-identical tool definitions (this is covered by a test).

## 2. The eight tools

These names are exact, and there are no other public tools. Every input schema is **strict**: unknown arguments such as `user_id`, `price`, `total_paise` or `status` are rejected, not ignored. No tool accepts a user ID; the user always comes from the bearer token. Amounts in inputs are **rupees**; outputs carry integer `*Paise` values plus `*Rupees` display strings.

| Tool | Input | Changes state | Purpose |
|---|---|---|---|
| `search_restaurants` | `city?`, `cuisine?`, `name_query?`, `diet?`, `allergens?`, `max_budget?` (₹), `max_price_band?`, `min_rating?`, `max_eta_minutes?`, `limit?` (1–25, default 10), `offset?` | no | Restaurants in the user's city (by default), with the profile diet and allergens always applied. Closed restaurants are listed with `orderable: false` and reasons. Other cities are listed only when requested, and are never orderable. `name_query` never falls back to another city |
| `get_menu` | `restaurant_id`, `max_price?` (₹), `max_spice_level?`, `only_eligible?` | no | Full menu with dataset values (price, `vegType`, `jainFriendly`, allergens, spice, prep time, rating, ETA). Each dish has `eligible` and `ineligibleReasons` for this user. Works for closed restaurants |
| `add_to_cart` | `dish_id`, `quantity?`, `mode?`: `add` (default, **increment**), `set` (exact), `remove`, `replace_cart` | yes | Cart changes with every rule enforced: quantity 1–50, diet, allergens, city, opening hours, one restaurant per cart. A dish from a second restaurant fails with `CART_RESTAURANT_CONFLICT`; `replace_cart` is the explicit, user-approved switch |
| `view_cart` | — | no | Re-validated cart: lines, current prices, subtotal, projected total, budget status, the ₹2,000 status, and `issues` |
| `preview_order` | — | creates a confirmation | Re-runs every rule and returns items, subtotal, delivery fee, total, delivery point, ETA, `budget`, `highValue`, `requiresHighValueApproval`, a **single-use `confirmationId`** and `expiresAt`. **Not** approval, and does not place anything. The description tells the agent to show the preview and wait for the user's explicit confirmation |
| `place_order` | `confirmation_id`, `idempotency_key?` | yes | Places the order only with a valid, unexpired, unused confirmation that still matches the cart, prices, address and restrictions, and only while the restaurant can take it. A retry with the same `idempotency_key` returns the same order (`replayed: true`) |
| `track_order` | `order_id` | no | Status and full history of the user's own order. Statuses after `PLACED` are **simulated** (`simulated: true`); there is no live GPS or delivery partner |
| `cancel_order` | `order_id`, `reason?` | yes | Cancels the user's own order while it is `PLACED` or `ACCEPTED`; otherwise `ORDER_NOT_CANCELLABLE` |

Tool annotations: `readOnlyHint` on search, menu, cart view and tracking; `destructiveHint` on `place_order` and `cancel_order`. Every tool declares an `outputSchema`. Key fields are typed and additional fields are allowed, so MCP Inspector `--strict` reports **0 errors and 16 portability warnings**, all about the equivalent `additionalProperties: {}`/`true` spelling or a nullable field.

## 3. Result format

- **Success:** `structuredContent` (typed JSON) plus one text block. The text block is a **trusted** one-line summary written by the server, followed by the payload inside `<untrusted-data source="<tool>">…</untrusted-data>` (Phase 3 `serializeUntrustedData`). The payload is JSON with `<`, `>` and `&` escaped, so catalog text cannot close or forge the block.
- **Failure:** `isError: true`, text `ERROR <CODE>: <message>`, followed by `<untrusted-data source="error">{"error":{code,message,details?,violations?}}</untrusted-data>`. Codes are the commerce and guardrail codes (`docs/API_CONTRACT.md` §7), plus `INTERNAL_ERROR`.
- **Why errors carry no `structuredContent`:** MCP SDK clients validate `structuredContent` against the tool's success `outputSchema` even when `isError` is true, so a structured error would make real clients reject the result. This was found by a test and fixed.
- **Invalid or unknown arguments** become tool errors through SDK input validation. Unexpected exceptions become a generic `INTERNAL_ERROR`, never a stack trace or SQL. The server's `initialize` result also includes **instructions**: the confirm-before-placing flow, and `UNTRUSTED_DATA_SYSTEM_NOTICE`.

## 4. Confirmation and high-value approval

1. `preview_order` → show the preview to the user → the user explicitly confirms → `place_order` with its `confirmation_id`. A conversational "yes" is not a confirmation ID: any string that isn't one returns `CONFIRMATION_INVALID`.
2. **Above ₹2,000** (strictly), `place_order` fails with `HIGH_VALUE_APPROVAL_REQUIRED` until the user's approval has been recorded **on that confirmation** through the authenticated REST endpoint `POST /api/v1/orders/approve-high-value`. In the Genie web app, that call is made only after a genuine user click (Phase 8). Then `place_order` succeeds with the same `confirmation_id`.
3. **Limitation for external MCP clients.** The eight-tool contract has no approval tool, and none is added. `place_order` never grants approval. A pure MCP client (Claude Desktop, Cursor, Inspector) therefore **cannot complete an order above ₹2,000 on its own**: the user must approve it in the Genie app, or by calling the REST endpoint with the same token. A client that calls that REST endpoint itself is not proof that a human approved; only the first-party UI can provide that assurance.
4. The user's own budget is a separate, soft limit. `budget.status: "over_budget"` is a warning shown in the preview, and it does not block placement.

## 5. Connecting clients

Get a token first, for example `curl -s -X POST <API>/api/eval/token -H 'content-type: application/json' -d '{"diet":"veg","allergens":[],"city":"Bengaluru"}'`, or log in. Treat the token as a secret. The examples below use placeholders.

| Client | Configuration | Tested |
|---|---|---|
| **MCP Inspector** (CLI, 2.18.0) | `npx @modelcontextprotocol/inspector --cli http://localhost:4000/mcp --transport http --header "Authorization: Bearer <token>" --method tools/list` | **Yes**, against the compiled standalone server on a throwaway schema: `tools/list` (8 tools), `get_menu R001`, `add_to_cart` and an allergen refusal all worked. Without a token the Inspector receives the 401 and tries interactive OAuth (`auth_required`), as expected. Inspector 2.18.0 asks for Node ≥ 24.22.1 and warned on 24.5.0, but ran |
| **Genie agent** (`apps/agent`, Phase 7) | Official SDK `Client` + Streamable HTTP to `MCP_URL`, one client per chat message with the user's own bearer token (`ARCHITECTURE.md` §6.9) | **Yes**, end to end in the agent's integration tests against the real MCP server |
| **Cursor** | `~/.cursor/mcp.json`: `{"mcpServers":{"twiggy":{"url":"http://localhost:4000/mcp","headers":{"Authorization":"Bearer <token>"}}}}` | **No** (documented configuration only) |
| **Claude Desktop** | Claude Desktop's built-in remote connectors expect OAuth, which this server does not implement. Use the `mcp-remote` stdio bridge in `claude_desktop_config.json`: `{"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","http://localhost:4000/mcp","--header","Authorization:${TWIGGY_AUTH}"],"env":{"TWIGGY_AUTH":"Bearer <token>"}}}}` | **No** (documented configuration only) |

## 6. Security properties (tested)

- **Isolation.** Each request is authenticated on its own and served by a fresh server instance bound to that user, so there is no shared state between requests. Two users calling tools in parallel never see each other's carts. A forged `Mcp-Session-Id` carries nothing, because identity comes only from that request's token.
- **Cross-user access.** Another user's confirmation returns `CONFIRMATION_INVALID`; another user's order returns `ORDER_NOT_FOUND`.
- **No simulator.** There is no simulator, approval or any other extra tool, and no extra route.
- **No secrets in outputs or logs.** No token, token hash, confirmation hash, snapshot hash, user ID or secret appears in any tool output or log.
- **Prompt injection.** All 8 injected restaurant descriptions appear only inside the untrusted-data block, never in the trusted summary line, and change no decision. See `docs/SECURITY.md` §7.
