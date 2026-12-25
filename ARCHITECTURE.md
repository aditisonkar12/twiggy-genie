# Twiggy Genie --- Architecture Specification

**Status:** Implementation baseline\
**Repository:** `https://github.com/aditisonkar12/twiggy-genie`\
**Dataset source:** `data/source/` (preserve original files unchanged)

## 1. Goals and non-goals

Build a secure, multi-user food-ordering assistant with a real commerce
backend, a remote MCP server, and a streaming Genie web experience. The
same backend rules must apply whether an order is initiated from Genie,
Claude Desktop, Cursor, or MCP Inspector.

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
    streaming.
-   PostgreSQL + Prisma.
-   Zod for runtime input/output validation.
-   pnpm workspaces; keep the first implementation simple rather than
    introducing unnecessary infrastructure.

Use a hosted PostgreSQL database for deployment. Deploy the web app
separately from the long-running API/MCP service if the chosen
platform's serverless runtime cannot reliably support Streamable HTTP
and the order simulator.

## 3. System context

``` mermaid
flowchart LR
  U[User] --> W[Genie Web]
  C[Claude / Cursor / MCP Inspector] --> M[MCP Streamable HTTP]
  W --> A[Agent Service]
  A --> M
  W --> API[Commerce REST API]
  M --> S[Auth + Tool Adapter]
  S --> API
  API --> D[(PostgreSQL)]
  API --> SIM[Order Lifecycle Simulator]
  A --> L[LLM Provider]
```

The agent calls the same MCP tools exposed to external clients. Tool
adapters call domain services; they must not duplicate commerce rules.

## 4. Monorepo layout

``` text
twiggy-genie/
├── apps/
│   ├── web/                  # Next.js UI, streaming chat, cart panel
│   ├── api/                  # Fastify REST API
│   ├── mcp-server/           # Streamable HTTP MCP endpoint at /mcp
│   └── agent/                # LLM orchestration, conversation state, SSE
├── packages/
│   ├── database/             # Prisma schema, migrations, seed
│   ├── shared/               # shared types, schemas, errors
│   ├── commerce/             # domain services and policy enforcement
│   ├── guardrails/           # pure diet/allergen/budget/hours/untrusted-text policies
│   └── config/               # validated environment configuration (Zod)
├── data/
│   └── source/               # original supplied dataset; do not edit
├── evaluations/
│   ├── intents/              # copied/normalized test intents
│   ├── scripts/              # evaluation runner
│   └── reports/              # generated, secret-free reports
├── tests/
│   ├── integration/
│   ├── security/
│   └── e2e/
├── docs/
│   ├── AUDIT.md
│   ├── API_CONTRACT.md
│   ├── MCP_TOOLS.md
│   ├── SECURITY.md
│   └── EVALUATION.md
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

A deterministic background worker or scheduled process advances eligible
orders through:
`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. Record
every transition in `OrderStatusEvent`. Cancellation is a separate
guarded transition and must not be permitted after the configured cutoff
(document the cutoff).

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
