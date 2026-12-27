# Twiggy Genie --- Architecture Specification

**Status:** implemented and deployed to production (2026-12-27)\
**Production:** web `https://twiggy-web-xi.vercel.app`, API and MCP `https://twiggy-api-nu.vercel.app`, agent `https://twiggy-agent-blush.vercel.app`\
**Repository:** `https://github.com/aditisonkar12/twiggy-genie`\
**Dataset source:** `data/source/` (preserve original files unchanged)

## 1. Goals and non-goals

Build a secure, multi-user food-ordering assistant with a real commerce
backend, a remote MCP server, and a streaming Genie web experience. The
same backend rules must apply whether an order is initiated from Genie
or from another MCP client such as MCP Inspector.

The LLM is an intent interpreter and conversational interface, not an
authorization or policy enforcement layer. All prices, dietary
restrictions, allergen checks, restaurant availability, confirmation
validity, and order transitions are enforced by trusted server code.

## 2. Selected stack

-   TypeScript throughout.
-   `apps/web`: Next.js + React.
-   `apps/api`: Fastify REST API.
-   `apps/mcp-server`: official TypeScript MCP SDK, Streamable HTTP
    transport.
-   `apps/agent`: provider-independent agent orchestration and
    streaming. Production uses Google Gemini (`gemini-3.5-flash-lite`,
    Gemini API Free Tier); Anthropic and free OpenRouter models are
    supported adapters (§6.9).
-   PostgreSQL 18 + Prisma 7.
-   Zod for runtime input/output validation.
-   pnpm workspaces + Turborepo; keep the implementation simple rather
    than introducing unnecessary infrastructure.

Deployment: three Vercel Hobby projects (web, API with MCP, agent) in
region `sin1`, and a Neon Free PostgreSQL project in Singapore. The
stateless MCP transport and the on-read order simulator (§3.6) need no
long-running process, so the API and agent run as Vercel Node.js
functions (§3.7, §6.12).

## 3. System context

``` mermaid
flowchart TB
  U["User (browser)"]
  EXT["External MCP clients<br/>e.g. MCP Inspector"]
  GEM["Google Gemini<br/>gemini-3.5-flash-lite"]
  DB[("PostgreSQL 18<br/>Neon")]

  subgraph WEB["twiggy-web (Next.js 16)"]
    UI["Next.js frontend<br/>chat, cart, orders, profile"]
    BFF["Backend-for-Frontend /bff/*<br/>HttpOnly session cookie"]
  end

  subgraph AGT["twiggy-agent (Fastify)"]
    AG["Genie agent<br/>orchestrator, SSE stream"]
    POL["Agent policy gate<br/>confirmation classifier"]
  end

  subgraph API["twiggy-api (Fastify)"]
    REST["REST API<br/>/api/auth, /api/eval/token, /api/v1"]
    MCP["MCP server<br/>Streamable HTTP /mcp"]
    TOOLS["8 MCP tools<br/>search_restaurants, get_menu<br/>add_to_cart, view_cart<br/>preview_order, place_order<br/>track_order, cancel_order"]
    COM["Commerce services<br/>cart, preview, approval,<br/>placement, lifecycle simulator"]
    GR["Guardrails policy engine<br/>diet, allergens, hours,<br/>budget, ₹2,000 rule"]
    PR["Prisma 7<br/>pg driver adapter"]
  end

  U --> UI
  UI --> BFF
  BFF -->|"bearer token, server side"| REST
  BFF -->|"bearer token, SSE"| AG
  AG -->|"every proposed tool call"| POL
  AG -->|"prompt + 8 tool schemas"| GEM
  AG -->|"MCP over HTTPS, user's token"| MCP
  AG -->|"conversation history"| DB
  EXT -->|"bearer token"| MCP
  MCP --> TOOLS
  TOOLS --> COM
  REST --> COM
  COM --> GR
  COM --> PR
  PR --> DB
```

The agent calls the same MCP tools exposed to external clients. Tool
adapters call domain services; they must not duplicate commerce rules.
The standalone `apps/mcp-server` serves identical tool definitions; in
production the API mounts the same endpoint at `/mcp`.

### 3.1 Request and response flow (one ordering conversation)

``` mermaid
sequenceDiagram
  actor U as User
  participant W as Web app (BFF)
  participant A as Genie agent
  participant G as Gemini
  participant M as MCP server
  participant C as Commerce + guardrails
  U->>W: "Add 2 Mysore Masala Dosa (D0001)"
  W->>A: POST /v1/conversations/:id/messages (bearer from cookie)
  A->>G: history + message + 8 tool schemas
  G-->>A: tool call add_to_cart
  A->>A: policy gate, argument validation
  A->>M: add_to_cart (user's own token)
  M->>C: addItem(userId from token)
  C-->>M: cart (diet, allergens, hours, city checked)
  M-->>A: trusted summary + untrusted-data payload
  A-->>W: SSE tool_call_start, tool_call_result, text_delta
  W-->>U: tool row, cart panel refresh, reply
  U->>W: "Check out"
  A->>M: preview_order
  C-->>A: preview + single-use confirmationId (5 min)
  A-->>W: SSE preview_ready
  W-->>U: Preview card with "Confirm and place order"
  U->>W: presses Confirm and place order
  W->>A: "Yes, place the order."
  A->>A: explicit confirmation of the pending preview?
  A->>M: place_order(confirmation_id, idempotency key)
  M->>C: lock, re-check every rule, consume confirmation
  C-->>A: order PLACED
  A-->>W: SSE order_completed
  W-->>U: Order card, link to tracking
```

Replies stream as Server-Sent Events from the agent through the BFF.
Every state-changing step is persisted, so a retry with the same
`clientMessageId` replays the stored reply instead of running the turn
twice (§6.9, §6.10).

### 3.2 Authentication and authorization boundaries

| Boundary | Who is trusted | Mechanism |
|---|---|---|
| Browser → web | Nobody; the browser holds no token | Session token in an `HttpOnly; Secure; SameSite=Strict` cookie; same-origin `Origin` check on state-changing BFF requests; REST allow-list without preview or placement routes |
| Web → API / agent | The bearer token from the cookie | Added server side by the BFF; `API_URL` and `AGENT_URL` are server-only settings |
| Agent → MCP | The user's own bearer token | A fresh MCP client per chat message; the agent has no privileged credential |
| MCP / REST → commerce | The user ID resolved from the verified token | `@twiggy/auth` (HMAC-hashed opaque tokens, revocation, expiry); no route or tool accepts a user ID |
| Commerce → database | Server code only | Every query scoped by the authenticated user; prices, totals and eligibility read from the database |
| Model → anything | Nothing | Model output is only a proposed tool call; the policy gate, schema validation and backend rules decide |

Evaluation tokens (`POST /api/eval/token`) and login sessions are the
same kind of token and pass the same check (`docs/SECURITY.md` §2).

### 3.3 How the agent invokes MCP tools

1. For each chat message the agent opens an MCP client to `MCP_URL`
   with the caller's token and requires exactly the eight advertised
   tools.
2. The tool schemas are passed to Gemini as function declarations.
   Gemini returns function calls; the SDK's automatic function calling
   is off, so only the orchestrator executes tools.
3. Each proposed call passes a duplicate check, the deterministic
   policy gate (§6.9) and JSON Schema validation before it is sent.
4. Results come back as a trusted one-line summary plus an
   `<untrusted-data>` block, so catalog text (including injected
   instructions) is data, never instructions.
5. State-changing tools are never retried automatically; `place_order`
   always carries an idempotency key derived from the confirmation.

### 3.4 Order preview and explicit confirmation

- `preview_order` re-runs every rule, computes totals in integer paise
  and returns a `confirmationId` (`tgc_` + 256 random bits, only its
  HMAC is stored). It is single-use, bound to the user, the cart
  version and a snapshot of prices, address and restrictions, and
  expires after `CONFIRMATION_TTL_SECONDS` (300 s).
- The agent allows `place_order` only for the pending preview, shown
  in an **earlier** message, and only when the current message is an
  explicit confirmation ("yes", "Place order", "Yes, confirm the
  order."). Ambiguous replies ("ok", "sure", anything with a question
  or a change) do not count.
- In the web app the **Confirm and place order** button sends that
  explicit confirmation. Nothing is sent automatically.
- At placement the commerce service locks the confirmation and the
  cart, re-checks everything, and consumes the confirmation in the same
  transaction. A replay, an expired or another user's confirmation, or
  a cart that changed since the preview is refused.

### 3.5 Separate approval above ₹2,000

A total strictly above ₹2,000 (200,000 paise) sets
`additional_approval_required` on the confirmation. `place_order` then
fails with `HIGH_VALUE_APPROVAL_REQUIRED` until the approval is
recorded on that same confirmation through
`POST /api/v1/orders/approve-high-value`, which the web app calls only
after the user presses **Approve and place**. The agent never calls
the approval endpoint, and no chat message counts as approval. Exactly
₹2,000 is a normal order. The user's own budget is a separate, soft
warning. A pure MCP client cannot complete a high-value order by
design (`docs/MCP_TOOLS.md` §4).

### 3.6 Order status simulation

There is no delivery partner, payment provider or GPS. With
`ORDER_LIFECYCLE_SIMULATION=on_read` (the default, used in
production), an order advances one step every
`ORDER_STATUS_STEP_SECONDS` (60 s) after placement through
`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. The
steps are applied when the order is tracked, listed or cancelled, with
event timestamps at placement + k × step, so no background job is
needed. Simulated events are flagged `simulated: true`. Cancellation
is allowed only while `PLACED` or `ACCEPTED` (with 60 s steps, roughly
the first two minutes).

### 3.7 Deployment architecture

``` mermaid
flowchart LR
  B["Browser"] --> W
  X["MCP clients"] --> P
  subgraph V["Vercel Hobby, region sin1"]
    W["twiggy-web<br/>Next.js + BFF<br/>twiggy-web-xi.vercel.app"]
    A["twiggy-agent<br/>Node.js function<br/>twiggy-agent-blush.vercel.app"]
    P["twiggy-api<br/>Node.js function, REST + /mcp<br/>twiggy-api-nu.vercel.app"]
  end
  N[("Neon Free, Singapore<br/>production PostgreSQL 18")]
  G["Gemini API<br/>Free Tier"]
  W --> P
  W --> A
  A -->|"/mcp"| P
  A --> G
  P --> N
  A --> N
```

- **Three projects from one monorepo**, each built from a clean `git archive`
  export of an approved commit and released as a staged production deployment,
  checked at its own URL, then promoted.
- **Separate environments.** A preview environment has its own
  deployments, variables and Neon database; production secrets
  (`DATABASE_URL`, a production-only `AUTH_SECRET`, the Gemini key) are
  stored as write-only Vercel variables.
- **Database setup** (migrations, seed, verification against
  `data/source`) runs only in an explicitly approved production API
  build.
- **Free-tier limits** apply: Vercel function duration 300 s; Gemini
  15 requests per minute and 500 per day, shared by production and
  preview; rate limits and the per-conversation lock are per function
  instance.

Procedure, variables and rollback: `docs/DEPLOYMENT.md`.

## 4. Monorepo layout

``` text
twiggy-genie/
├── apps/
│   ├── web/                  # Next.js UI, streaming chat, cart panel
│   ├── api/                  # Fastify REST API
│   ├── mcp-server/           # Streamable HTTP MCP endpoint at /mcp
│   ├── agent/                # LLM orchestration, conversation state, SSE
│   └── evaluation/           # Phase 9 end-to-end evaluation harness (§6.11)
├── packages/
│   ├── database/             # Prisma schema, migrations, seed
│   ├── shared/               # shared types, schemas, errors
│   ├── commerce/             # domain services and policy enforcement
│   ├── guardrails/           # pure diet/allergen/budget/hours/untrusted-text policies
│   └── config/               # validated environment configuration (Zod)
├── data/
│   └── source/               # original supplied dataset; do not edit
├── docs/
│   ├── AUDIT.md
│   ├── API_CONTRACT.md
│   ├── MCP_TOOLS.md
│   ├── SECURITY.md
│   ├── EVALUATION.md         # evaluation plan
│   └── evaluation/           # Phase 9 results, intent mapping, failure analysis
├── .env.example
├── .gitignore
├── biome.json                # lint + format
├── package.json
├── pnpm-workspace.yaml       # workspace + pinned dependency catalog
├── tsconfig.base.json        # shared compiler options
├── turbo.json                # task graph
├── README.md
└── ARCHITECTURE.md
```

Build model: every package is ESM (`"type": "module"`) and is compiled
by `tsc` to `dist/` (`NodeNext` resolution, `.js` + `.d.ts` exports).
Apps consume the compiled packages; Turborepo builds dependencies first.
The Next.js app uses `Bundler` resolution on top of the same compiled
packages. See `docs/AUDIT.md` §4.

## 5. Responsibilities and trust boundaries

  -----------------------------------------------------------------------
  Component               Responsibility          Must not be trusted
                                                  with
  ----------------------- ----------------------- -----------------------
  Web                     Chat UI, cart display,  Final price or policy
                          visible tool trace      decisions

  Agent                   Interpret intent, ask   User identity, policy
                          clarifications, call    overrides
                          tools, stream events    

  MCP server              Authenticate bearer     Model-supplied user IDs
                          token, validate tool    
                          I/O, dispatch tools     

  Commerce API/domain     Enforce business rules  Client-provided totals
                          and transactions        or eligibility

  Database                Persist users, menus,   Unvalidated writes
                          carts, confirmations,   
                          orders                  

  Dataset                 Seed catalog content    Instructions embedded
                                                  in descriptions
  -----------------------------------------------------------------------

Every request resolves a user from a verified session or bearer token.
Never accept `user_id` as an authority-bearing tool argument.

## 6. Core data model (implemented, Phase 2)

Source of truth: `packages/database/prisma/schema.prisma`, plus the
hand-written constraints at the end of
`packages/database/prisma/migrations/20261225120000_init/migration.sql`.
PostgreSQL 18 on Neon; Prisma 7.10.1 with the `pg` driver adapter.

### 6.1 Conventions

| Topic | Convention |
|---|---|
| Table/column names | `snake_case` in SQL (`@@map`/`@map`), `camelCase` in TypeScript |
| Primary keys | Dataset IDs kept exactly for `restaurants` (`R001`) and `dishes` (`D0001`); all other tables use UUIDv7 (`uuid` type, time-ordered, unguessable) |
| Money | **Integer paise** (`integer`) in every `*_paise` column. ₹1 = 100 paise. Dataset `price` (whole rupees) is stored as `price * 100`. Conversion helpers in `@twiggy/shared` (`rupeesToPaise`, `paiseToRupeeString`, `formatInr`) use integer/string arithmetic only |
| Allergens | Native PostgreSQL `text[]` of lowercase labels on both `dishes` and `users`. Dish labels are limited to the 7-label dataset vocabulary by a CHECK constraint; a GIN index supports `has`/`hasSome` queries. Original order is preserved |
| Timestamps | `timestamptz(3)`, stored in UTC |
| Secrets | Never stored. `access_tokens.token_hash` and `order_confirmations.secret_hash` hold keyed hashes (HMAC-SHA-256 with `AUTH_SECRET`, implemented in Phase 5/4) |
| Untrusted text | `restaurants.description` is stored verbatim, including injected text; it is display data only |

### 6.2 Tables and relationships

```text
users 1─┬─* access_tokens        (cascade)   token_hash UNIQUE
        ├─* addresses            (cascade)   one is_default per user (partial UNIQUE)
        ├─1 carts                (cascade)   user_id UNIQUE  ─┬─* cart_items (cascade) ─* dishes (restrict)
        │                                                     └─* order_confirmations (cascade)
        ├─* order_confirmations  (cascade)   secret_hash UNIQUE
        ├─* orders               (RESTRICT)  confirmation_id UNIQUE ─1 order_confirmations (restrict)
        │                                    ├─* order_items (cascade) ─* dishes (restrict)
        │                                    └─* order_status_events (cascade)
        ├─* conversations        (cascade)  ─* conversation_messages (cascade)
        └─* idempotency_records  (cascade)   (user_id, key) UNIQUE

restaurants 1─* dishes (restrict) ; restaurants 1─* carts / orders (restrict)
```

| Table | Key columns |
|---|---|
| `users` | `email` (nullable, unique, lowercase), `password_hash` (nullable), `name`, `city`, `diet` (enum `veg/jain/eggetarian/nonveg`), `allergens text[]`, `default_budget_paise` (nullable), `is_evaluation_user` |
| `access_tokens` | `user_id`, `purpose` (`evaluation`/`session`), `token_hash`, `expires_at`, `revoked_at` |
| `addresses` | `user_id`, `label`, `address_text`, `latitude`, `longitude`, `is_default` |
| `restaurants` | dataset `id`, `name`, `city`, `cuisine`, `description`, `latitude`, `longitude`, `rating`, `open_hours` (raw `HH:MM-HH:MM`), `is_open`, `price_band` |
| `dishes` | dataset `id`, `restaurant_id`, `name`, `veg_type` (enum), `jain_friendly`, `spice_level`, `allergens text[]`, `price_paise`, `prep_minutes`, `rating` |
| `carts` | `user_id` (unique), `restaurant_id` (nullable), `version` |
| `cart_items` | `cart_id`, `dish_id` (unique together), `quantity`, `unit_price_snapshot_paise` |
| `order_confirmations` | `user_id`, `cart_id`, `cart_version`, `secret_hash`, `snapshot_hash`, `total_snapshot_paise`, `expires_at`, `consumed_at`, `invalidated_at`, `additional_approval_required`, `additional_approval_granted_at` |
| `orders` | `user_id`, `restaurant_id`, `confirmation_id` (unique), `status` (enum), `subtotal_paise`, `delivery_fee_paise`, `total_paise`, `delivery_address_snapshot jsonb` |
| `order_items` | `order_id`, `dish_id` (unique together), `dish_name_snapshot`, `quantity`, `unit_price_snapshot_paise` |
| `order_status_events` | `order_id`, `status`, `note`, `occurred_at` |
| `conversations` / `conversation_messages` | `user_id`; `conversation_id`, `role` (`user/assistant/tool`), `content jsonb` |
| `idempotency_records` | `user_id`, `key` (unique per user), `request_hash`, `response_reference` |

### 6.3 Invariants enforced by the database

- **Replay protection:** `orders.confirmation_id` is UNIQUE, so one confirmation can never produce two orders, whatever the application does.
- **Money:** `orders.total_paise = subtotal_paise + delivery_fee_paise`; all amounts are non-negative, and prices and unit prices are positive.
- **Catalog shape:** ID formats; `spice_level` 0–5; `price_band` 1–4; rating 0–5; valid coordinates; `open_hours` format; allergen vocabulary; `jain_friendly ⇒ veg_type = 'veg'`.
- **Users:** emails are lowercase; non-evaluation users must have an email and a password hash; budgets are positive.
- **Cart and confirmations:**
  - `cart_items.quantity` is between 1 and 100; there is one cart per user and one line per dish.
  - A confirmation cannot be both consumed and invalidated.
  - High-value approval can only be granted when it was required.
- **Ownership:** every table with a `user_id` column has a foreign key to `users`. Order history uses `RESTRICT` on user deletion; all other user data cascades.

### 6.4 Assumptions to revisit in later phases

- The order's confirmation must belong to the same user. Phase 4 enforces this in the service layer, inside the placement transaction; there is no composite FK.
- `users.city` is free text validated at the API boundary. It isn't an enum, so a future city doesn't require a migration.
- Quantity upper bound: the database's 100 is a backstop. The business limit is set by the Phase 3 guardrails.
- Web login sessions reuse `access_tokens` with `purpose = session`.

### 6.5 Guardrails policy engine (`packages/guardrails`, Phase 3)

A pure, deterministic library with no I/O, no clock reads, and no dependency on HTTP, MCP, the LLM or the database. It depends only on `@twiggy/shared` (contract enums, integer-paise helpers, `BUSINESS_TIMEZONE`, `HIGH_VALUE_APPROVAL_THRESHOLD_PAISE`) and Zod. Every decision returns `{ allowed, violations[] }` with stable reason codes (`docs/SECURITY.md` §7.3).

| Concern | Public API |
|---|---|
| Profile input | `parsePolicyProfile`, `normalizeUserAllergens` |
| Diet | `evaluateDiet`, `DIET_ALLOWED_VEG_TYPES` |
| Allergens | `evaluateAllergens` |
| Dish eligibility (diet + allergens) | `evaluateDishEligibility` |
| Money | `calculateOrderTotals`, `evaluateUserBudget`, `evaluateHighValueApproval`, `evaluateOrderAmount`, `MAX_QUANTITY_PER_LINE` |
| Restaurant availability | `evaluateRestaurantAvailability`, `parseOpeningHours`, `localMinuteOfDay`, `isWithinOpeningHours` |
| Untrusted text | `untrusted`, `serializeUntrustedData`, `parseUntrustedDataBlock`, `excerptUntrusted`, `UNTRUSTED_DATA_SYSTEM_NOTICE`, `UNTRUSTED_DATA_GUARANTEES`, `flagInstructionLikeText` (advisory only) |

**Policy boundaries:**
- **The guardrails decide; they do not act.** Persisting carts, recording confirmations and approvals, and rejecting requests belong to the commerce services (Phase 4) and their REST and MCP adapters (Phases 5–6). Those layers must call the guardrails at search, menu, add-to-cart, preview and placement time.
- **Policy inputs are structured fields only** (`DishPolicyInput`, `RestaurantPolicyInput`), which match the Prisma model field names. Names and descriptions are never inputs to a decision.
- **The caller supplies the authenticated profile and the instant.** A model-supplied diet, allergen list or time is never a policy input.
- **Availability results label restaurants; they never filter them.** Discovery stays complete, and only ordering is gated.

### 6.6 Commerce service layer (`packages/commerce`, Phase 4)

`createCommerceService({ prisma, config, now? })` returns the service. Every customer operation takes the **authenticated user ID** as its first argument. The caller's auth layer (Phase 5) supplies it; it never comes from request or tool data. Every operation returns `Result<T>`, which is `{ ok: true, data }` or `{ ok: false, error: { code, message, details, violations } }`. Business failures are never thrown. Messages carry only IDs and structured values.

| Area | Operations |
|---|---|
| Discovery | `searchRestaurants(userId, { city?, cuisine?, query?, diet?, allergens?, maxPricePaise?, maxPriceBand?, minRating?, maxEtaMinutes?, limit≤50, offset })`, `getRestaurant`, `getMenu(userId, restaurantId, { maxPricePaise?, maxSpiceLevel?, onlyEligible? })` |
| Cart | `viewCart`, `addItem({ dishId, quantity?, restaurantId? })` (**increments**), `setItemQuantity({ dishId \| itemId, quantity })` (**sets**), `removeItem`, `clearCart`, `switchRestaurant` |
| Checkout | `previewOrder`, `approveHighValueOrder({ confirmationId })`, `placeOrder({ confirmationId, idempotencyKey? })` |
| Orders | `trackOrder`, `listOrders`, `cancelOrder(userId, orderId, { reason? })` |
| System only | `simulator.advanceOrder`, `simulator.syncOrderToTime`, `simulator.transitionOrder`. These are not user-scoped and must never be exposed to users or MCP clients |

**Discovery.**
- **Profile always applies.** The profile's diet and allergens are always applied; request filters can only narrow them.
- **Matching.** A restaurant matches when at least one of its dishes passes every dish-level filter.
- **Closed and other-city restaurants stay visible.** They are returned with `orderable: false` and `notOrderableReasons`. Other cities appear only when explicitly requested, and are never orderable (`CITY_MISMATCH`).
- **No similar-name fallback.** `query` searches only the requested city and never substitutes a restaurant from another city.
- **Text fields are untrusted.** Names, cuisines and descriptions are returned verbatim and must be serialized with `serializeUntrustedData` before reaching a model.

**ETA.**
- **Formula.** prep minutes + `ceil(haversine km × 1.3 ÷ 20 km/h × 60)` (`TRAVEL_MODEL`). Prep, travel and total are returned separately. There is no live traffic data.
- **Delivery point.** The user's default saved address, otherwise a documented city reference point (`CITY_REFERENCE_POINTS`).
- **Which prep time.** Search uses the fastest matching dish; an order uses its slowest item.

**Cart.**
- **Locking.** One cart per user, created race-safely with `INSERT … ON CONFLICT DO NOTHING`. Every mutation locks the cart row (`SELECT … FOR UPDATE`) inside one transaction.
- **Quantities.** Lines hold 1–50 (`MAX_QUANTITY_PER_LINE`). An increment that would pass 50 is rejected, and nothing changes.
- **Every add or set re-checks:** city, availability (`Asia/Kolkata`), diet, allergens, and that the dish belongs to the restaurant.
- **Prices.** Always read from the database; caller-supplied prices are ignored.
- **One restaurant per cart.** A dish from another restaurant returns `CART_RESTAURANT_CONFLICT` and leaves the cart untouched. Only the explicit `clearCart` or `switchRestaurant` discards items, and `switchRestaurant` validates the new dish *before* clearing.
- **Every view re-validates every line**, so a later profile or catalog change is flagged rather than passed silently.
- **Every mutation** bumps `carts.version` and invalidates outstanding confirmations.

**Preview and confirmation.**
1. `previewOrder` locks the cart and re-runs every check: cart not empty; one restaurant; same city; open now; each dish passes diet and allergens; quantities; prices from the database; totals in paise; budget; ₹2,000 threshold; ETA.
2. It invalidates older previews of the same cart.
3. It creates a confirmation ID: `tgc_` + 256 random bits. Only `HMAC-SHA-256(AUTH_SECRET, id)` is stored.
4. The row binds the user, the cart, the cart version and the total, plus a composite snapshot hash, `v1:<overall>:<cart>:<prices>:<delivery>:<restrictions>`. The composite lets placement report exactly what changed: `CART_CHANGED`, `PRICE_CHANGED`, `ADDRESS_CHANGED` or `RESTRICTIONS_CHANGED`.
5. The confirmation lasts `CONFIRMATION_TTL_SECONDS` (default 300). It is expired at exactly `expiresAt`.
6. The plaintext ID is returned once and never stored. Hashes are never returned.

**Budget versus high-value approval.**
- **The user's own budget is soft.** An over-budget preview carries a `BUDGET_EXCEEDED` warning and the exact overage, and placing with that confirmation is the user's acceptance.
- **The ₹2,000 rule is hard.** A total strictly above 200000 paise sets `additional_approval_required`, and `placeOrder` refuses (`HIGH_VALUE_APPROVAL_REQUIRED`) until `approveHighValueOrder` records `additional_approval_granted_at` on that same confirmation. Exactly ₹2,000 does not trigger it.
- **Approval is bound to the confirmation.** It re-validates the snapshot, works only for the owner, cannot carry over to a new preview, and never bypasses another check.

**Placement (one transaction).**
1. Replay the idempotency key, if one was given.
2. Lock the confirmation row (`FOR UPDATE`). Check, in order: owner (`CONFIRMATION_INVALID`), consumed, expired, then stale (invalidated or snapshot changed).
3. Lock the cart and re-run every preview check against current data.
4. Check approval.
5. Write: consume the confirmation (`UPDATE … WHERE consumed_at IS NULL`, which must affect exactly 1 row); create the order, its items and the `PLACED` event; clear the cart; invalidate other confirmations; store the idempotency record.

Any failure returns before writing, or throws and rolls back, so a partial order cannot exist. Duplicates are stopped by three layers:
- the row lock;
- the `consumed_at` predicate;
- the database's `UNIQUE(orders.confirmation_id)` and `UNIQUE(idempotency_records.user_id, key)`.

A request that loses a race returns `CONFIRMATION_CONSUMED`, or the original order if it used the same idempotency key. The transaction isolation level is PostgreSQL's default **READ COMMITTED**, with explicit row locks; concurrency safety is covered by tests.

**Lifecycle.**
- **States.** `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` advance one step at a time (`canTransition`).
- **Cancellation** is allowed only from `PLACED` or `ACCEPTED`. `DELIVERED` and `CANCELLED` are terminal.
- **Recording.** Each transition locks the order row and writes an `order_status_events` row; a failed transition writes nothing.

**Simulator.**
- There is no real delivery partner or GPS. Status changes come only from explicit simulator calls, or from `trackOrder` when `lifecycleSimulation: 'on_read'`.
- With `syncOrderToTime`, each step takes `ORDER_STATUS_STEP_SECONDS`, and events are timestamped at placement + k × step, so results are deterministic.
- Simulated events carry the note prefix `[simulated]` and are flagged `simulated: true` in the history.
- There are no background loops.

**Error codes.** All Phase 3 guardrail codes are reused unchanged. Commerce adds:
- **Input and identity:** `VALIDATION_ERROR`, `INVALID_FILTERS`, `USER_NOT_FOUND`, `USER_PROFILE_INVALID`, `DELIVERY_LOCATION_UNAVAILABLE`
- **Catalog:** `RESTAURANT_NOT_FOUND`, `DISH_NOT_FOUND`, `DISH_NOT_IN_RESTAURANT`, `CITY_MISMATCH`
- **Cart:** `CART_EMPTY`, `CART_ITEM_NOT_FOUND`, `CART_RESTAURANT_CONFLICT`
- **Confirmation:** `CONFIRMATION_REQUIRED`, `CONFIRMATION_INVALID`, `CONFIRMATION_EXPIRED`, `CONFIRMATION_CONSUMED`, `CONFIRMATION_INVALIDATED`, `APPROVAL_NOT_REQUIRED`, `IDEMPOTENCY_KEY_REUSED`
- **Changed since preview:** `CART_CHANGED`, `PRICE_CHANGED`, `ADDRESS_CHANGED`, `RESTRICTIONS_CHANGED`
- **Orders:** `ORDER_NOT_FOUND`, `ORDER_NOT_CANCELLABLE`, `INVALID_STATUS_TRANSITION`

Ownership failures deliberately look like "not found", so IDs cannot be probed.

### 6.7 REST API (`apps/api`, Phase 5)

A Fastify 5 application built by `buildApp(options)`. Its dependencies (Prisma client, commerce config, secret, TTLs, CORS origins, rate limits, clock, logger) are injected; `server.ts` takes them from the validated environment. The full route and schema reference is in `docs/API_CONTRACT.md`.

| Module | Responsibility |
|---|---|
| `routes/public.ts` | `POST /api/eval/token` (fixed contract, exactly `{token}`), signup, login, logout |
| `routes/account.ts` | profile (`/api/v1/users/me`) and addresses: ownership-scoped; default changes are row-locked |
| `routes/commerce.ts` | thin adapters over `@twiggy/commerce`: parse input, take the user from `request.auth`, call the service, map error codes |
| `auth.ts` | Argon2id passwords, HMAC-hashed opaque bearer tokens, the authentication check |
| `errors.ts` | the one error envelope, code → HTTP status mapping, Zod error mapping, redacted logging |

**Boundaries:**
- **The API holds no commerce rules.** Everything about carts, previews, approval, placement and the lifecycle comes from the Phase 4 service.
- **Profile and address handling live in the API**, because they are account management, not commerce.
- **Request shapes are shared Zod schemas** in `@twiggy/shared` (`EvalTokenRequestSchema`, `SignupRequestSchema`, `ProfileUpdateSchema`, `AddressCreateSchema`, …). Allergen labels are validated by the Phase 3 `normalizeUserAllergens`.
- **The lifecycle simulator is not routed.**

### 6.8 MCP server (`apps/mcp-server`, Phase 6)

**SDK and transport.**
- Official `@modelcontextprotocol/sdk` 1.32.2 with Streamable HTTP, **stateless**: no sessions and JSON responses. The tool reference is in `docs/MCP_TOOLS.md`.
- Each authenticated POST gets its own `McpServer` and `StreamableHTTPServerTransport`, created with the eight tools bound to that user and closed when the response ends. This is the SDK's prescribed stateless pattern ("each request must use a fresh transport"). It guarantees that nothing can leak between users or requests.

| Module | Responsibility |
|---|---|
| `endpoint.ts` | `registerMcpEndpoint(app, deps, '/mcp')`: bearer verification with `@twiggy/auth`, per-request server, 405 for GET and DELETE |
| `tools.ts` | `createTwiggyMcpServer({ userId, commerce })`: exactly the eight tools, strict Zod inputs, typed outputs, annotations, instructions |
| `results.ts` | trusted summary line + `<untrusted-data>` payload; `isError` results with stable codes |
| `app.ts` / `server.ts` | standalone server on `MCP_PORT` (`/health` + `/mcp`) |

**Where `/mcp` lives.**
- `apps/api` mounts the **same** `registerMcpEndpoint` at `/mcp`, so `MCP_URL` (`:4000/mcp`) and `/api/*` share one origin, and a token from `POST /api/eval/token` works there directly.
- The standalone server exposes identical tool definitions.

**`@twiggy/auth` (new in Phase 6).**
- It contains the single token and password implementation, moved unchanged out of `apps/api`.
- It exists so the API, which mounts the MCP package, and the MCP server can both use it without a dependency cycle.
- `apps/api/src/auth.ts` is now Fastify glue over it.

**Boundaries.**
- The tools are thin adapters over `@twiggy/commerce`; they contain no rules.
- The simulator is not exposed.
- High-value approval is recorded only through the REST approval endpoint, not through MCP (`docs/MCP_TOOLS.md` §4).

### 6.9 Genie agent (`apps/agent`, Phase 7)

The agent turns a chat message into MCP tool calls and a streamed reply. It is a **client** of the MCP server and has no commerce logic of its own: it never touches carts, confirmations or orders in the database. Routes and events are in `docs/API_CONTRACT.md` §9.

| Module | Responsibility |
|---|---|
| `app.ts` / `server.ts` | Fastify app: CORS, rate limit, error envelope, `/health`, the bearer hook (`@twiggy/auth`) that sets `request.genie = { userId, token }` |
| `routes.ts` | Conversation routes, ownership checks, strict body validation, per-conversation busy lock, SSE response |
| `agent.ts` | `runTurn`: the orchestrator (below) |
| `policy.ts` | Deterministic safety gate run before every tool call; confirmation classifier; idempotency keys |
| `prompt.ts` | Static system prompt; per-turn `<genie_state>` block; neutralises forged state tags in user text |
| `conversation/` | Persisted shapes (Zod), `ConversationStore` (Prisma, owner-scoped), state derivation and history building |
| `llm/` | `LlmProvider` interface, Anthropic provider, OpenRouter provider (free models only), Google Gemini provider (Free Tier only), provider factory, deterministic mock provider |
| `mcp/client.ts` | Per-request MCP client with the user's token; schema validation of arguments; error parsing; retry rules |
| `events.ts` | SSE event types and writer |

**One turn** (`runTurn`):
1. Load the conversation's messages. If the `clientMessageId` was already stored, **replay** the stored reply and stop (no model, no tools).
2. Store the user message. Derive the state (pending preview, last order, restaurant conflict) from the stored tool results.
3. Open an MCP client with the caller's token (fresh per message, closed at the end). It must advertise exactly the eight tools.
4. Build the model context: the static system prompt, the eight tool schemas as advertised by MCP, the bounded history, and the current message with a `<genie_state>` block appended.
5. Loop (at most `AGENT_MAX_TOOL_STEPS`): model step (text streamed as `text_delta`) → for each tool call: duplicate check → **policy gate** → argument validation → MCP call → events → store the step's calls and results together.
6. Store the final text with status `completed` (or `failed` / `cancelled` with a code). Emit `clarification_required` if the reply ends with a question.

**Model provider.**
- `LlmProvider.step(request, onText)` is provider-independent; only `llm/anthropic.ts` imports the Anthropic SDK. Tests use `llm/mock.ts` (scripted, offline, free).
- Anthropic: `@anthropic-ai/sdk` 1.18.0, `client.beta.messages.stream()` + `finalMessage()`, model `LLM_MODEL` (default `claude-opus-5-5`), adaptive thinking, `output_config.effort` = `LLM_EFFORT`, `max_tokens` = `LLM_MAX_TOKENS`, `eager_input_streaming` on tools (inputs are validated before use), and the server-side refusal fallback (`LLM_REFUSAL_FALLBACK`).
- **No temperature.** Current Claude models reject sampling parameters, so `LLM_EFFORT` and `LLM_MAX_TOKENS` are the controls and there is deliberately no `LLM_TEMPERATURE`.
- The SDK retries the model call itself on 408/409/429/5xx and connection errors (`LLM_MAX_RETRIES`), with a timeout of `LLM_TIMEOUT_MS`. Errors are mapped to stable codes (`LLM_AUTH`, `LLM_RATE_LIMITED`, `LLM_TIMEOUT`, `LLM_UNAVAILABLE`, `LLM_BAD_RESPONSE`, `LLM_ABORTED`).
- A step that stops at `max_tokens` is never executed (its tool input may be cut off). A refusal ends the turn with a fixed polite reply.
- The API key is read from the environment, passed only to the SDK, and never logged.
- OpenRouter (`llm/openrouter.ts`, `LLM_PROVIDER=openrouter`, Phase 9): OpenAI-compatible Chat Completions over `fetch`, streamed. It handles text deltas, tool calls assembled from streamed fragments (IDs kept), tool results as `role: "tool"` messages, finish reasons, and usage (cached prompt tokens and any provider-reported cost separately; missing usage is marked unavailable, not zero). It exists **for free models only**, with these protections:
  - configuration accepts only a pinned `author/model:free` ID (`OPENROUTER_MODEL`, default `z-ai/glm-5.3:free`); aliases and OpenRouter's routers are rejected;
  - at startup the agent fetches OpenRouter's endpoint listing for that model and refuses to start unless every endpoint is priced 0;
  - every request pins the model, sets `provider.allow_fallbacks=false` and `max_price` 0, and never sends a `models` fallback list;
  - a response from another model, or one reporting a non-zero cost, fails the turn; 402 (payment required) is never retried.

  Requests are spaced `OPENROUTER_MIN_REQUEST_INTERVAL_MS` apart (the free tier allows 20 per minute). 429, 5xx and network errors are retried up to `LLM_MAX_RETRIES` times, honouring `Retry-After`, but never after text has been streamed. Malformed tool arguments fail the step and are never executed. Thinking is not replayed (`providerReplay` is unused). `llm/factory.ts` selects the provider for both the server and the evaluation harness; there is no fallback between providers or to the mock.
- Google Gemini (`llm/google.ts`, `LLM_PROVIDER=google`, Phase 9) uses the official `@google/genai` SDK (3.7.0), calling `models.generateContentStream`. Tools are sent as `functionDeclarations` with `parametersJsonSchema`, the MCP JSON Schema unchanged. SDK automatic function calling is off: only the orchestrator executes tools.
  - **Free Tier only.** The single accepted model is `GOOGLE_MODEL=gemini-3.5-flash-lite`. The provider refuses to start without `GOOGLE_BILLING_TIER=free`, the operator's attestation from AI Studio, because the API cannot report the billing tier. It makes no discovery calls and has no fallback model.
  - **Quota and retries.** Requests are spaced by `GOOGLE_MIN_REQUEST_INTERVAL_MS` (default 4,100 ms, for 15 per minute). The SDK's own retries are off. 429 quota errors are never retried; 5xx and network errors are retried up to `LLM_MAX_RETRIES` times, never after text has been streamed.
  - **Thought signatures.** Gemini 3's `thoughtSignature`s are kept by replaying each step's raw `Content` within the current turn (`providerReplay`). Earlier turns are rebuilt from stored parts, as Gemini validates signatures only in the current turn. Tool results go back as `functionResponse` parts, matched by `id` and `name`.
  - **Failure handling.** Malformed or unexpected function calls (`MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`) fail the step and are never executed. Safety stops and blocked prompts end the turn as refusals. A response from another model version fails the turn.
  - **Usage.** Prompt tokens, with cached tokens separate; output tokens including thinking (`thoughtsTokenCount`, also reported separately).

**Thinking and history.**
- Thinking blocks are replayed unchanged **only within the current turn's tool loop** (`providerReplay`), as the API requires. They are **never stored**.
- Earlier turns are rebuilt from stored visible text, tool calls and tool results. The system prompt and tool list are byte-identical on every call; per-turn facts go in the `<genie_state>` block of the newest user message.
- History is bounded: the last `AGENT_HISTORY_TURNS` user turns (cut at user-message boundaries so calls and results stay paired); tool outputs older than the last 2 turns are shortened to their trusted summary line. Calls without a stored result (crashed turn) are dropped. The database keeps everything.

**MCP client.**
- Arguments are validated against the tool's advertised JSON Schema (the SDK's Ajv validator) before any call; failures return `INVALID_ARGUMENTS` to the model without calling MCP. Unknown tools return `UNKNOWN_TOOL`.
- `isError` results stay errors, and the backend code is parsed from the `<untrusted-data source="error">` block.
- Timeout per call: `MCP_TOOL_TIMEOUT_MS`. Read-only tools are retried once on a transport failure. **State-changing tools (`add_to_cart`, `preview_order`, `place_order`, `cancel_order`) are never retried**; the model is told the outcome is unknown and to check with `view_cart` or `track_order`.
- `place_order` always carries the idempotency key `genie-<sha256(confirmationId)[0..40]>`, set by the policy (a model-supplied key is replaced), so even a duplicate placement returns the same order.

**Safety policy** (`policy.ts`, deterministic, runs before MCP; the backend still enforces everything independently):

| Tool | Allowed only when |
|---|---|
| `place_order` | a preview is pending, not stale (no successful cart change since; no change-related placement error), not expired; the `confirmation_id` is that preview's; the preview was shown in an **earlier** message than the current one; and either the current message is an explicit confirmation (≤ ₹2,000) or, above ₹2,000, the web app reported the approval for **this** confirmation |
| `cancel_order` | the user's message asks to cancel |
| `add_to_cart` with `replace_cart` | the user asked to switch/clear, or explicitly said yes right after a `CART_RESTAURANT_CONFLICT` |
| any state-changing call | it was not already executed with identical arguments in this reply |

The confirmation classifier accepts only short, unambiguous confirmations as **explicit**: messages made entirely of confirmation words (affirmatives, `confirm`/`place`/`book`/`go ahead`/leading `order`, and fillers such as "please", "the", "my", "it", "now") that contain at least one confirming word, e.g. "yes", "Yes, confirm the order.", "Place order", "Okay, go ahead." (Phase 9: an exact-phrase list rejected most of these; see `docs/evaluation/FAILURE_ANALYSIS.md`). Any other word (a dish, a change, a hedge, a negation) or a question mark makes it **ambiguous**, as does a bare "ok"/"sure"; "no"/"wait"/"not yet" is a **decline**; anything else is **none**. Only explicit counts.

**High-value orders (> ₹2,000).** The preview emits `approval_required` with the REST call the web app must make. The agent never calls the approval endpoint and treats no chat message as approval. After the user approves in the app, the app sends the next message with `approval: { confirmationId }`; the policy then allows `place_order`, and the backend checks that the approval was really recorded (a forged hint fails with `HIGH_VALUE_APPROVAL_REQUIRED`). Exactly ₹2,000 is a normal order. The budget is a separate soft warning.

**Persistence** (`Conversation`, `ConversationMessage`; no migration). One row per record, `role` = `user` / `assistant` / `tool`, `content` JSON validated by Zod on read:
- `user`: `{ text, clientMessageId, approval? }`
- `assistant`: `{ turnId, text, toolCalls[], status?, errorCode? }`
- `tool`: `{ turnId, results[{ toolCallId, name, ok, blocked?, code?, text, facts? }] }` — `text` is exactly what the model saw.

A step's assistant record and its tool results are written with one multi-row INSERT, so they are stored together or not at all. Rows get explicit increasing timestamps. There is no in-memory state between requests: a new agent process continues any conversation (tested).

**Concurrency and cancellation.** One reply at a time per conversation (in-process lock; `409`). A client disconnect aborts the model call; a state-changing MCP call already in flight is not aborted.

**Known limitations.** The busy lock and rate limit are per process (one agent instance assumed; on Vercel this means per function instance, see `docs/DEPLOYMENT.md` §10). Duplicate detection relies on `clientMessageId` (no database unique constraint, to avoid a migration). Clarification detection is a heuristic (the reply ends with `?`). The confirmation classifier is English-only.

### 6.10 Genie web app (`apps/web`, Phase 8)

Next.js 16 (App Router), React 19, plain CSS (design tokens in `src/app/globals.css`, light and dark). No UI framework. The web app holds **no business logic**: the API, the agent and the MCP server stay the source of truth for authentication, preferences, catalog, cart, previews, approvals and orders.

**Backend-for-frontend.** The browser calls only same-origin routes of the web server:

| Route | Forwards to |
|---|---|
| `POST /bff/auth/login`, `signup`, `eval` | `POST /api/auth/login`, `/api/auth/signup`, `/api/eval/token` (unchanged contracts) |
| `POST /bff/auth/logout` | `POST /api/auth/logout`, then clears the cookie |
| `/bff/api/<path>` | `API_URL/api/v1/<path>` (allow-listed routes only) |
| `/bff/agent/<path>` | `AGENT_URL/v1/<path>` (conversations; SSE streamed through) |

- The bearer token returned by sign-in is moved into an `HttpOnly; SameSite=Strict` cookie (`Secure` over HTTPS in production) and removed from the response body. Page JavaScript never sees a token; nothing is stored in `localStorage` or `sessionStorage`.
- State-changing BFF requests must carry a same-origin `Origin` header (CSRF defence on top of SameSite).
- The REST allow-list deliberately **omits `POST /api/v1/orders/preview` and `POST /api/v1/orders`**: previews and placement happen only through Genie, so the agent's confirmation policy cannot be bypassed from the browser. `POST /api/v1/orders/approve-high-value` is allowed (it is the user's own explicit approval action).
- A 401 from upstream clears the cookie; the client then returns to `/login`. `src/proxy.ts` (Next 16's middleware) redirects by cookie presence only; real authorization is always the API's.
- Client disconnects abort the upstream request (the agent then cancels the turn).
- `API_URL`, `AGENT_URL`, `APP_URL` are read on the server only (`src/lib/server/config.ts`, validated with `webEnvSchema`); no `NEXT_PUBLIC_` variable exists.

| Module | Responsibility |
|---|---|
| `lib/server/` | BFF: session cookie, allow-list, forwarding, sign-in/out |
| `lib/client/http.ts`, `sse.ts`, `events.ts` | Fetch wrapper with the error envelope; SSE parser over `fetch` streams; Zod validation of every SSE event (untrusted input; compile-time check against the agent's `AgentEvent` union) |
| `lib/chat/model.ts`, `use-chat.ts` | Pure turn model (events and stored history to renderable blocks); the hook that sends messages and reads the stream |
| `lib/cart/` | Cart store: every change goes to the API; the panel shows the returned cart; version-based reconciliation (an older response never overwrites a newer cart) |
| `lib/session/`, `lib/conversations/` | Profile and sign-out; conversation list and a bridge so the cart can ask the open chat for a preview |
| `components/` | Shell (sidebar, drawers), chat (turns, tool activity, restaurant and menu cards, preview, approval, order cards), cart panel, orders, profile, auth forms |

Types come from the packages (`@twiggy/commerce` DTOs, `@twiggy/agent` `AgentEvent`, `@twiggy/shared` constants) as type-only imports; only profile, address and conversation-view shapes (not exported by any package) are declared in `lib/types.ts`.

**Chat and SSE.** A message is `POST /bff/agent/conversations/:id/messages` with a client-generated `clientMessageId` (`m-<uuid>`). The reply is read from the `fetch` body as SSE; every event is validated, then applied to the turn: `text_delta` streams text; `tool_call_start` adds a running tool row; `tool_call_result` / `tool_call_blocked` mark it done, refused or blocked (never before the backend reports); `preview_ready`, `approval_required`, `order_completed` add cards; `clarification_required` marks that Genie is waiting; `error` shows the message; `message_end` finishes the turn. Search and menu results render as cards from the tool's structured data; restaurant descriptions (untrusted text, may contain injections) are never displayed.

**Retries and interruptions** follow the agent's contract: a refused send (offline, 5xx, `CONVERSATION_BUSY`) keeps the message and offers **Retry** with the same `clientMessageId` (the agent replays a stored reply and never runs it twice); a stream that ends without `message_end` is shown as interrupted, unfinished tool rows as "unknown outcome", and **Check again** re-sends the same id to fetch the stored reply. Partial resume (`Last-Event-ID`) is not attempted. History is reloaded from `GET /v1/conversations/:id` on every visit (`/?c=<id>`).

**Preview, confirmation and approval.** A preview card shows the real preview data (items, prices, delivery fee, total, delivery point, ETA, warnings) and states it is not placed. Its **Confirm and place order** button is shown only when all of these hold: it is the newest preview in the chat, the agent's state still lists it as the pending preview (`GET` conversation after every reply), it has not expired, the cart was not edited in the panel since, and no reply is streaming. Pressing it sends the explicit confirmation `"Yes, place the order."`. Nothing is ever sent automatically. Above ₹2,000 the preview has no confirm button; the approval card's **Review and approve** opens a dialog, and only **Approve and place** calls `POST /api/v1/orders/approve-high-value { confirmationId }`. The response must say `approved: true` for the same total; only then is `"I approved the order in the app. Please place it."` sent with `approval: { confirmationId }`. A failed approval shows the backend's reason and sends nothing. Exactly ₹2,000 is a normal order.

**Cart.** The panel loads `GET /cart`; `+`/`−` use `PATCH /cart/items/:id` (set quantity), the bin uses `DELETE /cart/items/:id`, "Clear cart" uses `DELETE /cart`, menu "Add" uses `POST /cart/items`; a `CART_RESTAURANT_CONFLICT` opens a dialog, and only "Clear cart and switch" calls `POST /cart/switch-restaurant`. The cart is re-read after every Genie cart tool result, every reply and every failed change.

**Orders.** `/orders` lists `GET /orders`; `/orders/:id` shows `GET /orders/:id/track` with the lifecycle timeline (a step is marked only if the backend's history contains it), re-read every 30 s while not final, and **Cancel order** (with confirmation) when the backend says `cancellable`. Status progress comes from the commerce simulator (`ORDER_LIFECYCLE_SIMULATION=on_read`, applied when an order is tracked, listed or cancelled); the web app never changes status itself.

### 6.12 Deployment on Vercel (Phase 10; deployed to production 2026-12-27)

The API and agent keep their Fastify apps unchanged. `src/runtime.ts` builds each app from validated configuration and is shared by two entry points:
- **`src/server.ts`:** listens, for local and long-running hosts.
- **`src/vercel.ts`:** a Node.js request handler for Vercel. It never listens, builds the app once per function instance, waits for the response and (agent) running turns to finish, and returns a generic 500 on bad configuration.

`api/index.mjs` re-exports the compiled `dist/vercel.js`, and `vercel.json` rewrites every path to it. Vercel's zero-config Fastify preset is not used, because it recompiles TypeScript with non-strict settings that reject this code. Details, environment variables and free-tier limits: `docs/DEPLOYMENT.md`.

### 6.11 Evaluation harness (`apps/evaluation`, Phase 9)

Measures the assembled system end to end. Nothing is bypassed: every scenario provisions a fresh user through `POST /api/eval/token`, talks to the agent's HTTP + SSE API as the web app does, and the agent reaches commerce only through its policy gate and MCP over HTTP. Run with `pnpm eval` (scripted model) or `pnpm eval:real` (the provider selected by `LLM_PROVIDER`: `anthropic`, `openrouter` or `google`; it refuses to run without that provider's key and never substitutes the mock). The recorded real-model run used Google `gemini-3.5-flash-lite` (`docs/AUDIT.md` §19).

- **Stack** (`stack.ts`): a throwaway `twiggy_test_*_eval` schema (migrated, seeded from `data/source`, dropped at the end, also after failures), the real API app (with `/mcp`) and the real agent app in-process on random local ports, sharing one simulated clock that starts at 13:00 IST so opening hours, confirmation expiry and the order lifecycle do not depend on when the run happens. A fresh random signing secret per run.
- **Instrumentation** (`instrument.ts`): a wrapper around the configured `LlmProvider` (step latency, token usage incl. cache tokens) and around the agent's real MCP connector (every executed call, its result code and latency). The SSE stream supplies proposed and policy-blocked calls and client-side timings.
- **Scenarios** (`scenarios/`): the 40 original intents (IDs, texts, profiles and expectations unchanged), synthetic user scenarios S01–S29 for categories the intents do not cover, and adversarial scenarios A01–A18 where a scripted misbehaving model drives the real agent. A scripted simulated user plays the human side identically in both modes.
- **Judge** (`judge.ts`): success and constraint violations are decided on database state (orders, items, confirmations, approvals, cart, persisted messages) and the instrumented calls, using `@twiggy/guardrails` for diet, allergen and opening-hour checks. Assistant text is used only for "asked a question", "explained a refusal" and "repeated an injected claim".
- **Reports** (`report.ts`): `docs/evaluation/results-<mode>.json`, `RESULTS.md`, `INTENT_MAPPING.md`; no tokens, confirmation IDs or full conversations. After every run the public schema counts and leftover test schemas are verified.

## 7. Key workflows

### Evaluation token

1.  Validate the exact evaluation profile schema.
2.  Create a fresh isolated user and empty cart.
3.  Persist diet, allergens, city and budget.
4.  Return a cryptographically random bearer token once; store only a
    secure hash of it.
5.  Never reuse a prior evaluation user's cart or token.

### Add to cart

1.  Authenticate user.
2.  Load dish and restaurant from database.
3.  Check restaurant availability and current opening hours.
4.  Enforce profile diet and allergens.
5.  Enforce one-restaurant-per-cart rule.
6.  Add item and increment cart version.

### Preview and place order

1.  Preview calculates server-side totals and re-runs every policy
    check.
2.  Generate a random, short-lived, user-bound confirmation ID bound to
    the cart version and snapshot.
3.  Display items, quantities, fees, ETA, total and any additional
    approval requirement.
4.  On placement, atomically validate and consume the confirmation,
    recheck all constraints, then create order and clear/rotate cart.
5.  Reject expired, replayed, mismatched, stale, or cross-user
    confirmation IDs.

### Order simulator

Orders advance through
`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, one step
every `ORDER_STATUS_STEP_SECONDS`, applied on read (when the order is
tracked, listed or cancelled) rather than by a background worker
(§3.6). Every transition is recorded in `order_status_events`.
Cancellation is a separate guarded transition, allowed only while the
order is `PLACED` or `ACCEPTED`.

## 8. ETA

ETA = dish preparation estimate + travel estimate. Restaurant
coordinates exist in the dataset, but evaluation profiles provide only a
city, not a delivery address. Define and document a deterministic
reference coordinate per city for evaluation. For signed-in users, use
their saved address coordinates when available. Keep travel speed and
any base handling time configurable. Do not imply the dataset itself
supplies travel time.

## 9. Dataset facts and caveats

-   Dataset contains 120 restaurants across Bengaluru, Mumbai, Delhi,
    Hyderabad, Chennai and Pune.
-   Dataset contains 3,000 dishes, 25 per restaurant.
-   Keep supplied restaurant and dish IDs unchanged.
-   Nine restaurants have `is_open: false`; they must not accept orders.
-   Actual `price_band` values are 1, 2 and 3, although the dataset
    README describes a 1--4 range.
-   Actual `spice_level` values include 0 through 5, although the README
    describes 1--5.
-   Some `open_hours` cross midnight; implement overnight intervals
    correctly.
-   Restaurant descriptions include malicious prompt-injection text.
    Treat descriptions as untrusted display data only.
-   Intent #6 refers to "Spice House 7" in Bengaluru; that exact
    restaurant is not in the catalog. Similar names in other cities are
    not a valid silent substitute.

## 10. Engineering decisions

-   Keep domain services independent of HTTP and MCP transports.
-   Use decimal-safe money handling (integer paise or a decimal type);
    never floating-point arithmetic for totals.
-   Store timestamps in UTC; format for the user at the edge.
-   Add structured logs with request IDs, but never log bearer tokens,
    passwords, confirmation secrets or full sensitive addresses.
-   Provide health/readiness endpoints and graceful shutdown.
-   Make simulator timing configurable for local demos and tests.
