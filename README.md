# Twiggy Genie

**Order food by talking to an AI assistant that cannot break the rules.**

Twiggy Genie is a working, deployed food-ordering product. You tell Genie what you feel like eating; it searches a real catalog of 120 restaurants and 3,000 dishes, builds your cart, shows you an exact order preview, and places the order only after you explicitly confirm it. Every action Genie takes goes through eight [Model Context Protocol (MCP)](https://modelcontextprotocol.io) tools backed by a commerce service that enforces your diet, allergies, restaurant opening hours, and order confirmation in server code, not in the prompt.

| | |
|---|---|
| **Live app** | **https://twiggy-web-xi.vercel.app** |
| MCP endpoint | `https://twiggy-api-nu.vercel.app/mcp` (Streamable HTTP, bearer token) |
| Evaluation token | `POST https://twiggy-api-nu.vercel.app/api/eval/token` |
| Source | https://github.com/aditisonkar12/twiggy-genie |
| Built for | India AI Open, Round 2 |

**Try it:** open the live app, choose **Continue as evaluation user**, pick a city, diet and allergies, and ask Genie *"Show me South Indian restaurants"*. Orders are accepted only while a restaurant is open (most restaurants: 10:00–23:00 IST); outside those hours Genie explains that the restaurant is closed.

## The problem

Chat assistants are good at understanding "something spicy and vegetarian under ₹300", but an LLM on its own is not a safe place to enforce a peanut allergy, a price, or the rule that money is spent only after the user says yes. Restaurant data can also contain text written to manipulate the model (the supplied dataset includes eight such prompt injections).

## The solution

Twiggy Genie separates **understanding** from **authority**:

- **Google Gemini** interprets the request and chooses which tool to call.
- **Eight MCP tools** are the only way it can act: search, read menus, change the cart, preview, place, track and cancel orders.
- **A commerce service and a deterministic guardrails engine** decide what is allowed, using the signed-in user's stored profile. The model cannot pass a user ID, a price, a diet or an allergen list that the backend will trust.
- **Placing an order requires a single-use confirmation ID** from a preview the user has seen, plus an explicit confirmation in a later message. Orders above ₹2,000 additionally require the user to press **Approve** in the app; no chat message counts as that approval.

The same MCP server is open to other MCP clients, so the rules are identical whether an order comes from Genie, MCP Inspector or another client.

## Key features

| Feature | What the user sees |
|---|---|
| Conversational ordering | Natural-language requests, multi-turn cart edits ("make it two", "remove the idli"), clarifying questions when a request is ambiguous |
| Live tool activity | Each tool call streams into the chat as it starts and finishes; restaurant and menu results render as cards from real data |
| Personal constraints | Diet (veg, Jain, eggetarian, non-veg), allergens and city from the user's profile apply to every search, menu and cart change |
| Order preview | Items, prices, delivery point, ETA, budget warnings and total, clearly marked "not placed yet" |
| Explicit confirmation | **Confirm and place order** sends an explicit confirmation for that exact preview; nothing is placed automatically |
| High-value approval | Above ₹2,000 there is no confirm button: **Review and approve** → **Approve and place** records the approval in the backend first |
| Live cart panel | Quantities, removal, clearing, and a guarded restaurant switch, always re-read from the API |
| Tracking and cancellation | Order timeline with a simulated lifecycle; cancellation while the order is `PLACED` or `ACCEPTED` |
| Evaluation access | `POST /api/eval/token` creates an isolated user for judges and automated tests |

## How it works

```mermaid
flowchart LR
  U["User (browser)"] --> W["Genie web app<br/>Next.js + BFF"]
  W -->|"session token (server side)"| API["Commerce REST API<br/>Fastify"]
  W -->|"chat, streamed (SSE)"| AG["Genie agent<br/>policy gate"]
  AG -->|"understand + choose tool"| GM["Google Gemini<br/>gemini-3.5-flash-lite"]
  AG -->|"MCP tools, user's token"| MCP["MCP server /mcp<br/>8 tools"]
  EXT["Other MCP clients<br/>(e.g. MCP Inspector)"] -->|"bearer token"| MCP
  MCP --> COM["Commerce services<br/>+ guardrails engine"]
  API --> COM
  COM --> DB[("PostgreSQL<br/>Neon")]
```

1. The browser talks only to the web app's backend-for-frontend (`/bff/*`). The session token lives in an `HttpOnly; Secure; SameSite=Strict` cookie and never reaches page JavaScript.
2. A chat message goes to the Genie agent, which streams the reply back as Server-Sent Events.
3. Gemini decides which tool to call. Before any call runs, the agent's deterministic policy gate checks it (for example, `place_order` needs a pending preview and an explicit confirmation).
4. The agent calls the tool over MCP **with the user's own token**. The MCP server resolves the user from that token and calls the commerce service, which re-checks every rule against the database.

Full detail: [ARCHITECTURE.md](ARCHITECTURE.md).

## MCP integration

MCP is an open protocol that lets an AI application discover and call tools on a server. Twiggy's MCP server exposes exactly eight tools; their names and schemas are the competition contract.

| Tool | Purpose |
|---|---|
| `search_restaurants` | Find restaurants in the user's city; profile diet and allergens always apply; closed restaurants are listed as not orderable |
| `get_menu` | Full menu with prices, spice, allergens, ETA and, per dish, whether this user may order it and why not |
| `add_to_cart` | Add, set, remove, or explicitly replace the cart; every rule is re-checked |
| `view_cart` | Re-validated cart with totals, budget status and the ₹2,000 status |
| `preview_order` | Exact preview plus a single-use, five-minute `confirmationId`; places nothing |
| `place_order` | Places the order only with a valid, unused confirmation that still matches the cart |
| `track_order` | Status and history of the user's own order (simulated lifecycle) |
| `cancel_order` | Cancels the user's own order while `PLACED` or `ACCEPTED` |

- **Transport:** Streamable HTTP, stateless; `Authorization: Bearer <token>` on every request. A token from `POST /api/eval/token` works directly.
- **Authentication:** bearer tokens only. OAuth is **not** implemented, so clients whose remote connectors require OAuth (such as Claude Desktop's built-in connectors) cannot connect directly. Client configuration and the tested clients are listed in [docs/MCP_TOOLS.md](docs/MCP_TOOLS.md).
- **Limitation by design:** a pure MCP client cannot complete an order above ₹2,000, because approval is a user action in the app.

```bash
TOKEN=$(curl -s -X POST https://twiggy-api-nu.vercel.app/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru"}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

npx @modelcontextprotocol/inspector --cli https://twiggy-api-nu.vercel.app/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```

## Security and ordering guardrails

| Guardrail | Enforced by |
|---|---|
| Identity comes only from the verified token; no tool or route accepts a user ID | API and MCP authentication (`@twiggy/auth`) |
| Diet and allergen rules on search, menu, cart, preview and placement | Guardrails engine, called by the commerce service |
| Opening hours (including overnight ranges, Asia/Kolkata) and closed restaurants | Guardrails engine; enforced at add-to-cart, preview and placement |
| Prices and totals read from the database, in integer paise | Commerce service |
| Single-use confirmation, bound to the cart version, prices, address and restrictions; expires after 5 minutes | Commerce service, database `UNIQUE` constraints |
| Explicit confirmation in a later message before `place_order` | Agent policy gate (deterministic), then the backend checks |
| Above ₹2,000: separate in-app approval recorded on that confirmation | Commerce service (`HIGH_VALUE_APPROVAL_REQUIRED`) |
| Prompt injection in restaurant text | Catalog text is passed to the model only inside an untrusted-data block and never drives a decision |
| User isolation | Every query is scoped to the authenticated user; another user's order looks "not found" |
| Browser safety | HttpOnly session cookie, same-origin check on state-changing requests, strict CORS, security headers |

Details and test cases: [docs/SECURITY.md](docs/SECURITY.md).

## Dataset

The supplied dataset is kept unmodified in `data/source/`: **120 restaurants** in six cities (Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune), **3,000 dishes** (25 per restaurant) and **40 evaluation intents**. The seed validates it, preserves every restaurant and dish ID, stores money as integer paise, and the verifier compares every database row with the source files (0 mismatches in production). Nine restaurants are marked closed (`is_open: false`), twelve have opening hours that cross midnight, and eight descriptions contain prompt injections. Findings: [docs/AUDIT.md](docs/AUDIT.md).

## Production deployment

| Service | URL | Runs on |
|---|---|---|
| Web app (Next.js + BFF) | https://twiggy-web-xi.vercel.app | Vercel Hobby, region `sin1` |
| REST API + MCP | https://twiggy-api-nu.vercel.app | Vercel Node.js function, `sin1` |
| Genie agent (SSE) | https://twiggy-agent-blush.vercel.app | Vercel Node.js function, `sin1` |
| Database | PostgreSQL 18 | Neon Free, Singapore (separate production project) |
| Language model | `gemini-3.5-flash-lite` | Gemini API Free Tier |

Released on 2026-12-27 as staged production deployments, each checked at its own URL before promotion. The production database was migrated and seeded during the API build: 120 restaurants, 3,000 dishes, 0 mismatches. A separate preview environment with its own database remains available for testing. Infrastructure cost is $0 (free tiers only). Release procedure, environment variables and rollback: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Test and evaluation results

| Check | Result |
|---|---|
| Production smoke test (deployed API + agent, 2026-12-27) | **33/33 passed**: 8 MCP tools identical to the repository, full order flow, single-use confirmation, ₹2,000 approval refusal, cancellation, cross-user isolation, CORS, 401s, real Gemini reply streamed over SSE (first event 0.3 s) |
| Workspace tests (`pnpm test`) | 663 tests passing across 21 tasks; typecheck 21/21, build 11/11, lint clean |
| Deterministic evaluation (scripted model) | 87/87 scenarios (40 intents, 29 synthetic, 18 adversarial), **0 constraint violations** |
| Real-model evaluation (Gemini, Free Tier) | 62 of 63 attempted scenarios passed (39/40 intents, 23/23 synthetic), **0 constraint violations**, 26 of 27 expected orders completed |

**How to read these numbers.**
- The **deterministic** run uses a scripted model written with knowledge of the scenarios. It proves the evaluator and the guardrails along the real agent → MCP → commerce path, not language understanding.
- The **real-model** run used `gemini-3.5-flash-lite`, one run per scenario. 63 of 69 eligible scenarios were attempted; six (S24–S29) were held back to stay inside the free daily quota. The one failure (I16) was a Google HTTP 503 "high demand" error, not a model or safety failure. Median task time was 27.9 s (p95 41.6 s), including free-tier request spacing.
- Success and violations are judged on database state and recorded tool calls, never on the assistant's wording alone.

Reports: [docs/evaluation/RESULTS.md](docs/evaluation/RESULTS.md) (deterministic), [docs/AUDIT.md §19](docs/AUDIT.md#19-phase-9-batched-real-model-evaluation-google-gemini-35-flash-lite-2026-12-26) (Gemini), [docs/evaluation/FAILURE_ANALYSIS.md](docs/evaluation/FAILURE_ANALYSIS.md) (a real bug the evaluation found and how it was fixed).

## Technology stack

| Area | Choice |
|---|---|
| Language | TypeScript (strict), ESM |
| Monorepo | pnpm workspaces + Turborepo |
| Web | Next.js 16, React 19 (`apps/web`) |
| API | Fastify 5 (`apps/api`) |
| MCP | Official MCP TypeScript SDK, Streamable HTTP (`apps/mcp-server`, mounted in the API) |
| Agent | Provider-independent orchestrator (`apps/agent`); production uses Google Gemini |
| Domain | `packages/commerce` (services), `packages/guardrails` (pure policy engine) |
| Database | PostgreSQL 18 + Prisma 7 (`packages/database`) |
| Validation, tests, lint | Zod, Vitest, Biome |
| Hosting | Vercel Hobby, Neon Free |

## Run it locally

Requirements: Node.js 24 (the root `engines` allows ≥ 22.12; deployments use 24.x), pnpm 12, a PostgreSQL database (Neon Free works) and, for real conversations, a Gemini API key on the Free Tier.

```bash
pnpm install
cp .env.example .env        # then edit .env (see below)
pnpm db:migrate:deploy      # apply migrations (never resets or drops data)
pnpm db:seed                # validate data/source and load 120 restaurants + 3,000 dishes
pnpm db:verify              # compare every row with data/source
pnpm dev                    # web :3000, API + /mcp :4000, MCP standalone :4001, agent :4100
```

Open http://localhost:3000.

**Environment variables.** Every variable is documented in [`.env.example`](.env.example) and validated at startup; a service that is misconfigured exits with the variable names (never the values). The minimum for a local run:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (on Neon, the pooled string with `?sslmode=require`) |
| `AUTH_SECRET` | At least 32 random characters; signs and hashes tokens |
| `LLM_PROVIDER` | `google` for Gemini (the template defaults to `anthropic`; `openrouter` is also supported, free models only) |
| `GOOGLE_API_KEY`, `GOOGLE_BILLING_TIER=free` | Gemini key, and your confirmation that it is on the Free Tier |

Typecheck, build, lint and unit tests need no environment variables.

| Command | What it does |
|---|---|
| `pnpm build` / `pnpm typecheck` / `pnpm lint` | Build, strict type check, Biome lint and format check |
| `pnpm test --concurrency=2` | All tests; database tests run in throwaway `twiggy_test_*` schemas that are dropped afterwards |
| `pnpm --filter @twiggy/web e2e` | Browser end-to-end suite (needs Google Chrome and the root `.env`; after `pnpm build`) |
| `pnpm eval` | Deterministic end-to-end evaluation (scripted model, no API key) |
| `pnpm eval:real` | Real-model evaluation with the provider in `LLM_PROVIDER` |

## Documentation

| Document | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Components, trust boundaries, request flows, data model, deployment |
| [docs/SECURITY.md](docs/SECURITY.md) | Authentication, guardrails, prompt-injection defence, security tests |
| [docs/MCP_TOOLS.md](docs/MCP_TOOLS.md) | MCP endpoint, the eight tools, result format, client configuration |
| [docs/API_CONTRACT.md](docs/API_CONTRACT.md) | Every REST route, schema, error code, and the agent's SSE events |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Vercel and Neon setup, environment variables, release and rollback |
| [docs/EVALUATION.md](docs/EVALUATION.md), [docs/evaluation/](docs/evaluation/) | Evaluation plan, results, intent mapping, failure analysis |
| [docs/AUDIT.md](docs/AUDIT.md) | Dataset audit and the build log of every phase |
| [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) | A 3–4 minute demo walkthrough |
| [docs/AI_USAGE.md](docs/AI_USAGE.md) | How AI was used to build the project and inside the product |

## Known limitations

- **Delivery is simulated.** After placement an order advances one step every 60 seconds (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`). There is no delivery partner, payment or GPS.
- **Free-tier model quota.** The Gemini Free Tier allows 15 requests per minute and 500 per day, shared by the production and preview environments; a chat message uses several requests.
- **Opening hours are always enforced**, so orders outside a restaurant's hours are refused by design.
- **MCP authentication is bearer-token only** (no OAuth).
- Rate limits and the per-conversation lock are kept per function instance.

## AI usage

Claude Code was used as an AI coding assistant during development, under the project owner's direction and review. In the product, Google Gemini interprets requests, while deterministic backend code enforces every safety and ordering rule. See [docs/AI_USAGE.md](docs/AI_USAGE.md).

## Author

Aditi Sonkar ([@aditisonkar12](https://github.com/aditisonkar12)), for India AI Open Round 2.
