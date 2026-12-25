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
| `pnpm test` | Runs Vitest in every package that has tests |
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

## Project Status

Phases 1 (workspace foundation) and 2 (database, migrations, dataset seed) are complete. The services currently expose only `GET /health`. Commerce, MCP tools, agent and UI functionality come in later phases (see [docs/AUDIT.md](docs/AUDIT.md) §5).

## Competition

India AI Open – Round 2
