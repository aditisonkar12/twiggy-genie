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
│   ├── guardrails/           # diet/allergen/budget/confirmation checks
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

## 6. Core data model

Minimum entities:

-   `User`: id, email (nullable for evaluation-only users),
    password_hash (nullable for eval users), city, diet, allergens,
    default_budget, created_at.
-   `Address`: id, user_id, label, address_text, lat, lng, is_default.
-   `Restaurant`: dataset id, name, city, cuisine, description, lat,
    lng, rating, open_hours, is_open, price_band.
-   `Dish`: dataset id, restaurant_id, name, veg_type, jain_friendly,
    spice_level, allergens, price, prep_minutes, rating.
-   `Cart`: id, user_id, restaurant_id (nullable until first item),
    version, updated_at.
-   `CartItem`: id, cart_id, dish_id, quantity, unit_price_snapshot.
-   `Order`: id, user_id, restaurant_id, status, subtotal, delivery_fee,
    total, delivery_address_snapshot, created_at.
-   `OrderItem`: order_id, dish_id, dish_name_snapshot, quantity,
    unit_price_snapshot.
-   `OrderStatusEvent`: order_id, status, occurred_at, note.
-   `OrderConfirmation`: id, user_id, cart_id, cart_version,
    snapshot_hash, total_snapshot, expires_at, consumed_at,
    approval_level.
-   `Conversation`: id, user_id, created_at, updated_at.
-   `ConversationMessage`: conversation_id, role, content, created_at.
-   `IdempotencyRecord`: user_id, key, request_hash, response_reference,
    created_at.

Use database constraints and transactions for invariants, not just
application-level checks.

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
