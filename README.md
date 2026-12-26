# Twiggy Genie 🍔

**AI-powered food ordering through MCP.**

Twiggy Genie is being developed for India AI Open Round 2. It enables users to discover restaurants, explore menus, manage carts and place food orders using natural-language AI interactions.

## Project Objectives

- Build a Twiggy Commerce Backend.
- Implement a secure MCP server with eight ordering tools.
- Develop Genie, an AI-powered food ordering assistant.
- Enforce dietary, allergen and budget restrictions.
- Implement secure order confirmation and tracking.
- Evaluate the system using the provided competition dataset.

## Dataset

The original competition dataset is maintained, unmodified, in `data/source/`.

It contains 120 restaurants, 3,000 dishes and 40 sample evaluation intents. Verified facts, inconsistencies and prompt-injection cases are documented in [docs/AUDIT.md](docs/AUDIT.md) and [docs/SECURITY.md](docs/SECURITY.md).

## Technology Stack

| Area | Choice |
|---|---|
| Language | TypeScript 6 (strict), ESM throughout |
| Monorepo | pnpm 12 workspaces + Turborepo, versions pinned in the pnpm catalog |
| Web | Next.js 16 + React 19 (`apps/web`) |
| API | Fastify 5 (`apps/api`) |
| MCP | Official MCP TypeScript SDK, Streamable HTTP at `/mcp` (`apps/mcp-server`) |
| Agent | Provider-independent; Anthropic first (`apps/agent`) |
| Database | PostgreSQL + Prisma (`packages/database`) |
| Validation | Zod 4 |
| Tests / lint | Vitest, Biome |

See [ARCHITECTURE.md](ARCHITECTURE.md) for boundaries and data flow.

## Getting Started

Requirements: Node.js ≥ 22.12 (developed on Node 24) and pnpm 12.

```bash
pnpm install
cp .env.example .env     # then fill in DATABASE_URL, AUTH_SECRET, ANTHROPIC_API_KEY
```

| Command | What it does |
|---|---|
| `pnpm dev` | Builds the shared packages, then runs every app in watch mode (web :3000, api :4000, mcp-server :4001, agent :4100) |
| `pnpm build` | Production build of every package (Turbo builds dependencies first) |
| `pnpm typecheck` | Strict TypeScript check of every package |
| `pnpm test --concurrency=2` | Runs Vitest in every package that has tests. Use `--concurrency=2`: with every database suite in parallel against a remote database, some API tests fail intermittently (see [docs/AUDIT.md](docs/AUDIT.md) §14) |
| `pnpm lint` | Biome lint + format check (`pnpm lint:fix` applies safe fixes) |
| `pnpm check` | lint + typecheck + test + build |

Typecheck, build and lint need no environment variables. The services validate their environment at startup. If anything is missing, they exit with a list of the offending variable names, never their values.

## Database

PostgreSQL (developed on Neon) with Prisma 7. The schema, migrations, seed and client live in `packages/database`. The data model is described in [ARCHITECTURE.md §6](ARCHITECTURE.md).

### Setup

1. Create a PostgreSQL database and set `DATABASE_URL` in `.env`.
   - On Neon, use the **pooled** connection string with `?sslmode=require`.
   - Migrations need a direct connection. If `DIRECT_DATABASE_URL` is empty, it is derived automatically by removing `-pooler` from the Neon host.
   - For other providers that use a pooler, set `DIRECT_DATABASE_URL` explicitly.
2. Apply migrations and load the catalog:

```bash
pnpm db:inspect           # read-only: connection, tables, row counts, applied migrations
pnpm db:migrate:deploy    # apply committed migrations (never resets or drops data)
pnpm db:seed              # validate data/source, then idempotently load 120 restaurants + 3,000 dishes
pnpm db:verify            # compare every database row with data/source
```

### Commands

| Command | Purpose |
|---|---|
| `pnpm dataset:check` | Offline validation report for `data/source` (no database) |
| `pnpm db:generate` | Generate the Prisma client (also run automatically by build, typecheck and test) |
| `pnpm db:validate` | Validate `schema.prisma` |
| `pnpm db:migrate:status` | Show applied and pending migrations |
| `pnpm db:migrate:deploy` | Apply pending migrations (safe for shared and production databases) |
| `pnpm db:migrate:dev` | Create a new migration while developing. Needs a shadow database; Neon allows this, but never point it at production |
| `pnpm db:seed` | Seed or refresh the catalog. Re-running inserts nothing, restores drifted rows, and never deletes |
| `pnpm db:verify` / `pnpm db:inspect` | Read-only verification and inspection |

**Seeding rules:**
- The seed reads the original files in `data/source/` read-only. They are never modified.
- Restaurant and dish IDs are preserved exactly.
- If validation finds any error, the seed refuses to write anything and prints a report.

**Money is stored as integer paise** (₹1 = 100 paise; dataset prices × 100). Never use floating-point arithmetic for amounts; use `rupeesToPaise` / `formatInr` from `@twiggy/shared`.

### Tests

`pnpm test` runs the database integration tests against your `DATABASE_URL`. They run in **throwaway schemas** (`twiggy_test_*`) that are migrated, used and then dropped, so your application data is never touched. Without `DATABASE_URL` those tests are reported as skipped; set `REQUIRE_DB_TESTS=1` to make that an error instead.

## REST API

`apps/api` (Fastify) serves the competition evaluation-token endpoint, authentication, profile and addresses, and the commerce routes. The full reference, with every route, schema, error code and HTTP status, is in [docs/API_CONTRACT.md](docs/API_CONTRACT.md).

```bash
pnpm db:migrate:deploy && pnpm db:seed        # once
pnpm --filter @twiggy/api dev                 # http://localhost:4000 (or: pnpm dev for everything)
```

Example requests (placeholders only; tokens are opaque `tgt_…` strings):

```bash
# Evaluation token: creates a fresh evaluation user, returns exactly {"token": "..."}
curl -s -X POST http://localhost:4000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

# Signup / login
curl -s -X POST http://localhost:4000/api/auth/signup -H 'content-type: application/json' \
  -d '{"email":"person@example.com","password":"<a-long-password>","city":"Pune","diet":"jain","allergens":[]}'
curl -s -X POST http://localhost:4000/api/auth/login -H 'content-type: application/json' \
  -d '{"email":"person@example.com","password":"<a-long-password>"}'

# Authenticated calls
curl -s http://localhost:4000/api/v1/restaurants?cuisine=south%20indian -H 'authorization: Bearer <token>'
curl -s -X POST http://localhost:4000/api/v1/cart/items -H 'authorization: Bearer <token>' \
  -H 'content-type: application/json' -d '{"dishId":"D0001","quantity":2}'
curl -s -X POST http://localhost:4000/api/v1/orders/preview -H 'authorization: Bearer <token>'
curl -s -X POST http://localhost:4000/api/v1/orders -H 'authorization: Bearer <token>' \
  -H 'content-type: application/json' -d '{"confirmationId":"<from preview>"}'
```

**Security summary:**
- Passwords are hashed with Argon2id.
- Bearer tokens are stored only as HMAC-SHA-256 hashes.
- Identity comes only from the token.
- Requests are rate-limited, CORS is restricted to an allowlist, bodies are limited to 64 KB, and only JSON is accepted.
- See [docs/SECURITY.md](docs/SECURITY.md) §2.

API tests (`pnpm --filter @twiggy/api test`) run against a throwaway, seeded database schema and never touch your data.

## MCP server

The eight competition tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`) are served over **MCP Streamable HTTP** at `POST /mcp`. It is mounted in the API (`http://localhost:4000/mcp`, i.e. `MCP_URL`) and also runs standalone (`pnpm --filter @twiggy/mcp-server dev` on `MCP_PORT`, default 4001). Every request needs `Authorization: Bearer <token>`, for example a token from `POST /api/eval/token`.

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:4000/mcp --transport http \
  --header "Authorization: Bearer <token>" --method tools/list
```

Cursor and Claude Desktop configuration, the confirmation flow and the high-value approval limitation are described in [docs/MCP_TOOLS.md](docs/MCP_TOOLS.md). Only MCP Inspector has actually been tested.

## Genie agent

The chat backend (`apps/agent`, port `AGENT_PORT`, default 4100). It understands a request, calls the eight MCP tools as the signed-in user, and streams the reply as Server-Sent Events. It needs a model provider and a running API (for `MCP_URL`). The provider is either Anthropic (`LLM_PROVIDER=anthropic`, `ANTHROPIC_API_KEY`, model `LLM_MODEL`, default `claude-opus-5-5`) or OpenRouter **free models only** (`LLM_PROVIDER=openrouter`, `OPENROUTER_API_KEY`, pinned `OPENROUTER_MODEL`, default `z-ai/glm-5.3:free`), or Google Gemini on the **Gemini API Free Tier only** (`LLM_PROVIDER=google`, `GOOGLE_API_KEY`, `GOOGLE_MODEL=gemini-3.5-flash-lite`, and `GOOGLE_BILLING_TIER=free` once you have confirmed the tier in AI Studio). The OpenRouter provider refuses to start unless OpenRouter lists every endpoint of that model at price 0. Every request caps the price at 0 with no fallback, and free models are limited to 20 requests per minute and 50 per day (without purchased credits). Tests never call the real model; they use a scripted mock provider.

```bash
pnpm --filter @twiggy/agent dev            # after the API is running

TOKEN=$(curl -s -X POST http://localhost:4000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
CID=$(curl -s -X POST http://localhost:4100/v1/conversations -H "authorization: Bearer $TOKEN" \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).conversationId')
curl -N -X POST http://localhost:4100/v1/conversations/$CID/messages -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"message":"Find me a veg dosa","clientMessageId":"msg-0001"}'
```

Orders are always previewed first and placed only after an explicit confirmation in a later message; orders above ₹2,000 also need approval in the web app. Routes and SSE events: [docs/API_CONTRACT.md](docs/API_CONTRACT.md) §9. Design: [ARCHITECTURE.md](ARCHITECTURE.md) §6.9.

## Genie web app

The web app (`apps/web`, Next.js 16, port 3000) is the user-facing product: sign-up and sign-in, preferences and addresses, the Genie chat with live tool activity, a live cart, order preview and explicit confirmation, high-value approval, order history and tracking.

```bash
pnpm dev                                   # web :3000, api :4000 (with /mcp), agent :4100
# or, production build:
pnpm build && pnpm --filter @twiggy/web start
```

**Configuration** (root `.env`, read on the server only; nothing is exposed to the browser): `API_URL` (REST API), `AGENT_URL` (agent), `APP_URL` (the web app's own URL; cookies are `Secure` when it is `https://` in production). The agent additionally needs `ANTHROPIC_API_KEY`.

**How it connects.** The browser only talks to the web app's own `/bff/*` routes (backend-for-frontend). They forward to the API (`/api/v1/*`) and the agent (`/v1/*`), adding the user's bearer token from an **HttpOnly, SameSite=Strict cookie**. Page JavaScript never sees a token, and nothing is kept in `localStorage`. Sign-in uses the API's own endpoints: `POST /api/auth/signup|login|logout` for accounts and `POST /api/eval/token` for the "try it without an account" evaluation user. Chat replies are streamed as Server-Sent Events from the agent through the BFF; each tool call appears as it starts and completes (or is refused), and restaurant and menu results are shown as cards from the real tool data.

**Order tracking.** There is no real delivery partner: after placement an order advances one simulated step every `ORDER_STATUS_STEP_SECONDS` (default 60 s) through `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` when `ORDER_LIFECYCLE_SIMULATION=on_read` (the default; `off` keeps orders at `PLACED`). Orders can be cancelled only while `PLACED` or `ACCEPTED`.

**Ordering safety.** Previews and placement only happen through Genie: the browser cannot call the preview or order-placement endpoints. A preview shows the real items, prices, delivery point and ETA; the order is placed only when the user presses **Confirm and place order**, which sends an explicit confirmation for that preview (the agent's policy and the backend still check it). Above ₹2,000 there is no confirm button: the user must press **Approve**, which calls `POST /api/v1/orders/approve-high-value` for that confirmation, and only after the backend confirms it is Genie told to place the order. Details: [ARCHITECTURE.md](ARCHITECTURE.md) §6.10 and [docs/API_CONTRACT.md](docs/API_CONTRACT.md) §10.

**Tests.**

```bash
pnpm --filter @twiggy/web test             # component and BFF tests (isolated, mocked fetch)
pnpm build && pnpm --filter @twiggy/web e2e # end-to-end in a real browser (needs Google Chrome and the root .env)
```

The end-to-end suite starts the real API (with MCP), the real agent app and the production web build on a throwaway database schema (dropped afterwards), drives Google Chrome through ten scenarios and checks both the UI and the backend state. Because no Anthropic key is used in tests, the agent runs with a deterministic scripted model there; the real model is not exercised. Set `E2E_SCREENSHOTS=<dir>` to save screenshots.

## Evaluation

`apps/evaluation` runs the 40 original intents (IDs and texts unchanged), 29 synthetic user scenarios and 18 adversarial scenarios end to end through the real system. Each scenario follows the same path:
- a fresh user from `POST /api/eval/token`;
- the agent's HTTP + SSE API, its policy gate, and MCP over HTTP;
- the commerce services, on an isolated, seeded throwaway schema.

Success and constraint violations are judged on database state and on instrumented tool calls, never on assistant text alone.

```bash
pnpm eval        # deterministic mode: scripted model, no API key, no cost
pnpm eval:real   # real-model mode: the provider selected by LLM_PROVIDER (anthropic, openrouter or google)
pnpm --filter @twiggy/evaluation eval -- --only I01,S09   # a subset (written to apps/evaluation/.runs/)
```

Both modes need `DATABASE_URL` in the root `.env`. They never write to the application schema: the test schema is dropped afterwards and the public schema is verified.

`eval:real` refuses to run without the selected provider's key, or when OpenRouter cannot verify that the model is free. It records the reason and never substitutes another provider or the scripted model. With OpenRouter, the free tier's 50 requests per day limit how many scenarios fit in one day (each scenario makes several model calls).

**Latest results** (2026-12-26), from [docs/evaluation/RESULTS.md](docs/evaluation/RESULTS.md):

| Metric | Deterministic mode (scripted model) | Real model (`claude-opus-5-5`) |
|---|---|---|
| Scenarios run | 87 (40 intents, 29 synthetic, 18 adversarial) | **not run**: no `ANTHROPIC_API_KEY` configured |
| Task success | 87/87 (100%) | not run |
| Order completion | 32/32 | not run |
| Constraint violations | 0 (0 critical) | not run |
| Average tool calls per task | 2.9 (248 executed; 10 blocked by policy) | not run |
| Task latency, median / p95 | 8.4 s / 14.0 s (local stack + remote Neon database; no model time) | not run |
| Tokens / cost | 0 / $0 (no model API calls) | not run |

The deterministic numbers validate the evaluator and the guardrails along the real path. They say **nothing** about a real model's conversational quality, because the scripted model was written knowing the scenario texts.

**The failure found and fixed.** The first full run passed all 83 scenarios it had at the time. A follow-up probe of the agent's confirmation gate then found that 18 of 24 common explicit confirmations were refused, including "Yes, confirm the order." and "Place order". The cause was an exact-phrase list, which meant these orders could never be placed. The four new scenarios S26–S29 reproduced it end to end. After the fix and its regression tests they pass, and every confirmation-safety scenario still refuses as it should.

Details: [docs/evaluation/FAILURE_ANALYSIS.md](docs/evaluation/FAILURE_ANALYSIS.md). Intent-by-intent expectations: [docs/evaluation/INTENT_MAPPING.md](docs/evaluation/INTENT_MAPPING.md).

## Deployment

Zero-cost deployment design: three Vercel Hobby projects from this monorepo (`apps/web`, `apps/api`, `apps/agent`, region `sin1`), Neon Free Postgres, and the Gemini API Free Tier.
- The API and agent run as Vercel Node.js functions (`api/index.mjs`, which serves `dist/vercel.js`).
- Database migrations and seeding run only in the API build, and only for the environment named by `TWIGGY_DB_SETUP_TARGET`.

**Status:** prepared and verified with local `vercel build` and a smoke test of the built function bundles. **Not deployed yet.** The full guide, including environment variables, secret placement, free-tier limits and the testing checklist, is in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Project Status

Phases 1–9 are implemented: workspace, database and seed, guardrails, commerce services, the REST API with authentication and the evaluation-token endpoint, the MCP server, the Genie agent (conversational ordering over MCP with SSE streaming), the Genie web app and the end-to-end evaluation harness. Phase 9 is awaiting review. The real-model evaluation has not been run yet because no API key is configured. Known limitations are listed in [docs/AUDIT.md](docs/AUDIT.md) §14–§16.

## Competition

India AI Open – Round 2
