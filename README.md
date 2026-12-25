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

Typecheck, build, test and lint need no environment variables. The services validate their environment at startup. If anything is missing, they exit with a list of the offending variable names, never their values.

## Project Status

Phase 1 (workspace foundation) is complete. The services currently expose only `GET /health`; commerce, MCP tools, agent and UI functionality are implemented in later phases (see [docs/AUDIT.md](docs/AUDIT.md) §5).

## Competition

India AI Open – Round 2
