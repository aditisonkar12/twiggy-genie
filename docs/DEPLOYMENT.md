# Twiggy Genie — Zero-Cost Deployment (Vercel Hobby + Neon Free)

> **Status (2026-12-27): PRODUCTION deployed and verified; preview deployed and verified.**
>
> - **Preview:** web https://twiggy-genie-preview-web.vercel.app, API https://twiggy-genie-preview-api.vercel.app (`/mcp`, `/api/eval/token`), agent https://twiggy-genie-preview-agent.vercel.app. These are stable aliases on Preview deployments of commit `8f9571a`.
> - **Preview database:** Neon Free project `twiggy-preview` (aws-ap-southeast-1), migrated, seeded and verified by the API preview build (120 / 3,000, 0 mismatches).
> - **Production:** web https://twiggy-web-xi.vercel.app, API https://twiggy-api-nu.vercel.app (`/mcp`, `/api/eval/token`), agent https://twiggy-agent-blush.vercel.app. Released 2026-12-27 from commit `082bcff` with the staged procedure in §9.4; production smoke test 33/33.
> - **Production database:** Neon Free project `twiggy-production` (aws-ap-southeast-1, PostgreSQL 18.7), migrated, seeded and verified by the production API build (120 / 3,000, 0 mismatches).
> - **Production variables:** set on all three Vercel projects (Production target only, secrets *sensitive*), see §9.2. `TWIGGY_DB_SETUP_TARGET` is deliberately **not** a Production variable; it is passed once to the approved release build (§9.3).
>
> Steps marked ⏳ still need your explicit authorization; steps marked ✅ were executed.

**Budget: $0.** Only Vercel Hobby (free), Neon Free and the Gemini API Free Tier
are used. Neither Vercel Hobby nor Neon Free bills for overage: a Hobby feature
pauses for 30 days, a Neon Free project's compute is suspended. **Never add a
payment method or upgrade**: that is the only way either could charge.

---

## 1. Architecture

```mermaid
flowchart LR
  B[Browser] -->|HTTPS, HttpOnly cookie| W["twiggy-web (Next.js)<br/>apps/web<br/>pages + /bff/*"]
  W -->|"Bearer token (server-side)"| A["twiggy-api (Fastify)<br/>apps/api<br/>/api/* + /mcp"]
  W -->|"Bearer token, SSE"| G["twiggy-agent (Fastify)<br/>apps/agent<br/>/v1/*"]
  G -->|"MCP over HTTPS, user's token"| A
  G -->|Gemini API, server-side key| M[(gemini-3.5-flash-lite<br/>Free Tier)]
  A --> D[(Neon Free Postgres<br/>pooled endpoint)]
  G --> D
  E[Evaluators / MCP clients] -->|"/api/eval/token, /mcp"| A
```

| Vercel project | Root directory | Framework preset | Serves | Region |
|---|---|---|---|---|
| `twiggy-web` | `apps/web` | Next.js | the public website and its backend-for-frontend (`/bff/*`), `/healthz` | `sin1` (Singapore) |
| `twiggy-api` | `apps/api` | Other (one Node.js function) | `/api/eval/token`, `/api/auth/*`, `/api/v1/*`, **`/mcp`**, `/health` | `sin1` |
| `twiggy-agent` | `apps/agent` | Other (one Node.js function) | `/v1/conversations*` (SSE), `/health` | `sin1` |

- `/api/eval/token` and `/mcp` share one origin (the API project), as the evaluation contract requires.
- The API and agent are public Vercel URLs (every Vercel function is), but every route except `/health` and `/api/eval/token` / `/api/auth/*` requires a valid bearer token. The browser never calls them directly: only the web server does, with the token from the HttpOnly cookie.
- The standalone `apps/mcp-server` is not deployed: the API serves the same MCP endpoint.

### How the Fastify apps run on Vercel (adaptation, ✅ verified locally)

Vercel's zero-configuration Fastify support recompiles `src/server.ts` with its own TypeScript settings (strict null checks off), which **fails** on this strictly typed code (`NODE_TYPESCRIPT_ERROR`, reproduced with `vercel build`). Instead each backend uses Vercel's standard Node.js **`api/` function** convention:

- `apps/{api,agent}/api/index.mjs` (plain JavaScript) re-exports `dist/vercel.js`, compiled by **our own strict `tsc` build**.
- `src/vercel.ts` builds the same Fastify app as the local server (`src/runtime.ts`, shared with `src/server.ts`), once per function instance, and hands each request to Fastify. **It never calls `listen()`.**
- `vercel.json` rewrites every path to that one function, so Fastify does all routing exactly as on a long-running server.
- The handler returns only when the response has closed and, for the agent, every running chat turn has finished: a turn completes a started `place_order` even if the browser disconnects.
- An invalid configuration answers `500 {"error":{"code":"SERVICE_UNAVAILABLE"}}`; the log names the invalid variables only, never values.

---

## 2. Build settings (in each `vercel.json`, ✅ verified with `vercel build` 69.1.0)

| Setting | Value |
|---|---|
| Node.js | 24.x (`engines.node` in each app's `package.json`; the functions run `nodejs24.x`) |
| pnpm | 12.30.1. Vercel's build log: Corepack is detected, then disabled because of the Turbo version, and pnpm 12.30.1 is used from the `pnpm-lock.yaml` / `packageManager` detection (`Done … using pnpm v12.30.1`). `ENABLE_EXPERIMENTAL_COREPACK=1` is set anyway. |
| Install | `pnpm install --frozen-lockfile` (pnpm installs the whole workspace) |
| Build (web) | `cd ../.. && pnpm turbo run build --filter=@twiggy/web...` |
| Build (agent) | `cd ../.. && pnpm turbo run build --filter=@twiggy/agent...` |
| Build (API) | `cd ../.. && pnpm turbo run build --filter=@twiggy/api... && node scripts/vercel-db-setup.mjs` |
| Function duration | 300 s (Hobby maximum): API and agent functions, and the web `/bff/agent/*` streaming route |
| Region | `sin1` |
| Project setting | Keep **"Include files outside the root directory in the Build Step"** enabled (default): the apps depend on `packages/*` |

Local `vercel build` results: API function 12 MB, agent function 20 MB (incl. `@google/genai`), web build with all pages and BFF routes. A scan of every build output file for the actual secret values found none.

---

## 3. Environment variables and secret placement

Set these in **Vercel → Project → Settings → Environment Variables**, scoped per environment (**Preview** uses the preview database, **Production** the production database). Secrets are entered by you; they never appear in code, logs or chat.

### twiggy-web (no secrets at all)

| Variable | Secret? | Value |
|---|---|---|
| `APP_URL` | no | the web URL (preview: `https://twiggy-genie-preview-web.vercel.app`; production: `https://twiggy-web-xi.vercel.app`) |
| `API_URL` | no | the API URL of the same environment |
| `AGENT_URL` | no | the agent URL of the same environment |
| `ENABLE_EXPERIMENTAL_COREPACK` | no | `1` |

### twiggy-api

| Variable | Secret? | Value |
|---|---|---|
| `DATABASE_URL` | **secret** | Neon **pooled** connection string of that environment's database (`…-pooler…neon.tech…?sslmode=require`) |
| `DIRECT_DATABASE_URL` | **secret**, optional | Neon direct string; if unset, migrations derive it from the pooled one |
| `AUTH_SECRET` | **secret** | a NEW random value (≥ 32 chars) per environment, never your local one. Generate: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `APP_URL` | no | the web URL of the same environment |
| `CORS_ORIGINS` | no | the web URL (exact; never `*`) |
| `TRUST_PROXY` | no | `true` (safe on Vercel only: Vercel overwrites `X-Forwarded-For` with the client IP and does not forward client-supplied values) |
| `TWIGGY_DB_SETUP_TARGET` | no | `preview` as a variable on the Preview environment only. **Never** stored on Production: the approved production release build gets `production` once, through `--build-env` (§9.3) |
| `ENABLE_EXPERIMENTAL_COREPACK` | no | `1` |

Opening hours stay enforced (`ENFORCE_OPENING_HOURS` default `true`); all other variables keep the `.env.example` defaults.

### twiggy-agent

| Variable | Secret? | Value |
|---|---|---|
| `DATABASE_URL` | **secret** | same database as the API of that environment (pooled) |
| `AUTH_SECRET` | **secret** | **exactly the same** value as the API of that environment |
| `GOOGLE_API_KEY` | **secret** | your rotated Gemini key |
| `LLM_PROVIDER` | no | `google` |
| `GOOGLE_MODEL` | no | `gemini-3.5-flash-lite` |
| `GOOGLE_BILLING_TIER` | no | `free` (your attestation; the API cannot report the tier) |
| `MCP_URL` | no | `<API URL of the same environment>/mcp` |
| `APP_URL` | no | the web URL |
| `CORS_ORIGINS` | no | the web URL |
| `TRUST_PROXY` | no | `true` |
| `ENABLE_EXPERIMENTAL_COREPACK` | no | `1` |

**Never set** `OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY` on any project. There is no provider fallback.

**Do not set `NODE_ENV`** on any project. Vercel would also apply it to the install step, where `NODE_ENV=production` makes package managers skip devDependencies (TypeScript, Turbo, the Prisma CLI) and the build fails. Next.js sets `NODE_ENV=production` itself on Vercel (verified: the preview session cookie is `Secure`), and the API and agent do not read it.

---

## 4. Neon Free databases

Three **separate** Neon Free projects in one organization, each with its own endpoint and credentials:

| Neon project | Used by | State |
|---|---|---|
| `twiggy-genie` | local development and evaluation | unchanged; never used by Vercel |
| `twiggy-preview` | Vercel **Preview** | ✅ migrated, seeded, verified by the preview API build; disposable |
| `twiggy-production` | Vercel **Production** | ✅ created 2026-12-27 (Free, aws-ap-southeast-1, PG 18.7); migrated, seeded and verified by the production API build on 2026-12-27 (120 / 3,000, 0 mismatches) |

1. ✅ Created with `neonctl projects create` (Free plan, no card), region **AWS Asia Pacific (Singapore)** (`aws-ap-southeast-1`, closest to `sin1`), Postgres 18. Done for `twiggy-preview` and `twiggy-production`.
2. ✅ The **pooled** connection string (host contains `-pooler`) is stored as the *sensitive* `DATABASE_URL` of the matching Vercel environment. It was fetched in-process with `neonctl connection-string --pooled` and never printed. `DIRECT_DATABASE_URL` is not needed: migrations derive the direct host.
3. Prisma uses the pooled endpoint through `@prisma/adapter-pg` (a small `pg` pool per function instance; Neon's pooler absorbs many instances). The current development database already uses a Neon pooled endpoint, so every database test has run through the same kind of pooler.
4. **Migrations and seed run inside the API project's build** (✅ preview; ⏳ production, see §9.3), only when the build's `VERCEL_ENV` equals `TWIGGY_DB_SETUP_TARGET` (`scripts/vercel-db-setup.mjs`): `prisma migrate deploy` (applies the one committed migration; never resets or drops), the catalog seed (insert-or-update only; never deletes), and the verification against `data/source` (120 restaurants, 3,000 dishes, 0 mismatches). Any failure fails the build. A preview build can never touch the production database (different credentials per environment *and* the target check), and setting nothing skips it.
5. Verify: the API build log shows `[db-setup] … database ready.` and `db:verify` reports 120 / 3,000 with 0 mismatches (✅ preview; ⏳ production).

Neon Free limits (per project): 100 compute-hours/month, 1 GB storage, 5 GB egress/month, suspends after 5 minutes idle (sub-second wake-up). Exceeding them suspends the project; nothing is charged.

---

## 5. Preview deployment ✅ (executed 2026-12-27)

**First deployment rule.** Vercel's documentation states that a new project's first deployment is always a **production** deployment (even with `--target=preview`, from another branch, or if it fails). So each project was created with the CLI and its first deployment was a static placeholder page, with no app code, no variables and no database. Every app deployment after that is a Preview.

**What was executed (✅, 2026-12-27):**

1. ✅ Commits `5a3111d` (Phase 9) and `8f9571a` (Phase 10), pushed to `main`. The projects are **not** connected to Git: pushes do not deploy.
2. ✅ Neon `twiggy-preview` created with `neonctl` (Free, aws-ap-southeast-1).
3. ✅ `vercel project add` ×3, then the placeholder as each project's first (production) deployment.
4. ✅ Project settings through the Vercel API: root directory, framework (Next.js / Other), Node 24.x, source files outside the root directory, and **Vercel Authentication disabled** (the API and agent still require bearer tokens).
5. ✅ Preview-only variables (§3; secrets stored as *sensitive*). No Production variables.
6. ✅ `vercel deploy` (Preview) of a clean `git archive` export of `8f9571a`, so no untracked file or `.env` can be uploaded. Order: API (its build set up the preview database), agent, web. Then `vercel alias set` to the stable `twiggy-genie-preview-*.vercel.app` names.
7. ⏳ Optional free WAF rule (§9.4), not yet configured.

**Alternative, not used: a Git-connected dashboard setup.** Kept for reference only. These projects are deliberately **not** connected to Git, and production is released only with the staged procedure in §9.4.

1. Commit and push to `github.com/aditisonkar12/twiggy-genie`.
2. Create the `twiggy-preview` Neon project (§4).
3. In Vercel (Hobby, no card): **Add New → Project → Import** the repository **three times**, once per root directory (`apps/web`, `apps/api`, `apps/agent`). The framework preset is read from each `vercel.json`.
4. **Deployment Protection** (Settings → Deployment Protection) on **all three** projects: set **Vercel Authentication** to **Disabled** for the preview test. Otherwise Vercel puts a login wall in front of every preview URL, and the web server's calls to the API/agent (and MCP clients) are blocked. The API and agent still require bearer tokens.
5. Enter the **Preview**-scoped variables of §3 in each project, using the branch URLs (`https://<project>-git-<branch>-<scope>.vercel.app`) for `APP_URL`, `API_URL`, `AGENT_URL`, `MCP_URL`, `CORS_ORIGINS`. Set `TWIGGY_DB_SETUP_TARGET=preview` on the API project's Preview environment.
6. Push again (or redeploy) so all three preview builds use the variables. Order does not matter; the API build sets up the preview database.
7. **Firewall (free, optional):** on `twiggy-api`, one WAF rate-limit rule (Hobby allows one per project): *Request path starts with `/api/eval/token` or `/mcp`* → *Rate limit, fixed window 60 s, e.g. 120 requests, key IP* → *429*.
8. Run the automated smoke test against the preview (§7), then the manual checklist (§6).

---

## 6. Manual testing checklist (✅ preview, by the browser acceptance in §7; ⏳ production)

Open the preview website in a normal and an **incognito** window, on desktop and on a phone.

| # | Test | How | Expected |
|---|---|---|---|
| 1 | Sign up / log in / log out | `/signup`, then `/login` | Session cookie `HttpOnly; Secure; SameSite=Strict` (DevTools → Application → Cookies) |
| 2 | Profile | Profile page: diet, allergens, city, budget, address | Saved; later results respect it |
| 3 | Browse and filter | ask Genie "show me South Indian restaurants", or the restaurant cards | Real catalog, closed restaurants marked |
| 4 | Menu | "show me the menu of R001" | 25 dishes, ineligible ones explained |
| 5 | Cart | add, change quantity (+/−), remove | Cart panel updates |
| 6 | Conversational ordering | "order something spicy under 300, I'm vegetarian" | Tool activity and text **stream in** while you watch |
| 7 | Multi-turn edits | "make it two", "add one more", "remove it" | Cart follows |
| 8 | Clarification | "make it two" in a fresh chat | Genie asks what you mean |
| 9 | Preview + confirmation | ask to check out | Preview card; nothing placed until **Confirm and place order** |
| 10 | Above ₹2,000 | "add 7 × D0001 and check out" (₹2,401) | No confirm button; "yes" in chat does not place it; **Approve** does |
| 11 | Exactly ₹2,000 | a ₹200 dish × 10 | Normal confirmation, no approval |
| 12 | Tracking | open the order | Status advances every 60 s: Placed → Accepted → Preparing → Out for delivery → Delivered |
| 13 | Cancellation | cancel within 2 minutes; then try on a later order after 2 minutes | First succeeds; later is refused |
| 14 | Guardrails | a peanut-allergic profile asking for a peanut dish; a veg profile asking for chicken | Refused with the reason |
| 15 | Opening hours | order from R001 (10:00–23:00 IST) outside those hours | Refused (`RESTAURANT_CLOSED`) |
| 16 | Isolation | log in as a second user; open the first user's order URL | 404 |
| 17 | No secrets in the browser | DevTools → Sources / Network | No keys, no database URL, no bearer token in page JS or responses |

---

## 7. Automated smoke test (MCP + agent + security) ✅ locally and preview / ⏳ production

`apps/evaluation/src/smoke.ts` checks a running API and agent over HTTP, as an evaluator would: health; the exact eval-token body; MCP 401 without/with a forged token; `tools/list` (exactly 8 tools, **names, descriptions and schemas identical to the repository**); a full order through all 8 tools; non-confirmation refused; single-use confirmation; > ₹2,000 refused without approval; cancellation; cross-user `ORDER_NOT_FOUND` / 404; CORS; error responses without internals; one real Gemini chat message streamed as SSE with arrival timings.

```bash
# against the preview (creates evaluation users and orders in the PREVIEW database)
pnpm --filter @twiggy/evaluation smoke -- \
  --api https://<api-preview>.vercel.app --agent https://<agent-preview>.vercel.app --app-url https://<web-preview>.vercel.app
# add --no-llm to skip the one Gemini message
```

✅ **Live preview (2026-12-27): 33/33 checks passed.** Real-Gemini SSE straight from the agent: first event at 0.3 s, end at 6.9 s, 15 chunks.

✅ **Browser acceptance on the live preview** (Chrome, real Gemini, temporary script, not committed): 23/23. Covered:
- sign-up, and the session cookie `HttpOnly; Secure; SameSite=Strict`;
- web security headers;
- a chat-built cart, with "make it two" and back to one;
- preview, then **Confirm and place order** (no order before);
- tracking, then cancellation;
- above ₹2,000: a chat "yes" places nothing; **Approve and place** places it (database: approval recorded 4 s before placement);
- SSE **through the web BFF on Vercel**: first event at 0.2 s, end at 19 s, 12 chunks;
- the client disconnecting during `place_order`, then a retry with the same message ID: exactly one new order;
- user B gets 404 on user A's order; BFF without a session gets 401;
- a 390 px mobile layout without overflow;
- no secret values or key-shaped strings in the 9 browser scripts.

On the first run the high-value check failed because of a race in the test script, which waited for the UI turn instead of the backend. The database showed the app was correct; the fixed check passed on a re-run.

Earlier, against the **locally built Vercel bundles** (`pnpm --filter @twiggy/evaluation smoke:bundles`, which runs the `vercel build` output outside the repository on a throwaway database schema, dropped afterwards): the full run (with one real Gemini message) passed **32/33**. The one failure was a bug in the smoke test itself: it re-used an emptied cart with `mode: "set"`. After fixing it, the re-run without the chat message passed **29/29**, including the > ₹2,000 refusal; the 4 chat/SSE checks had already passed in the full run. The agent's real-Gemini SSE stream arrived incrementally: first event at 0.6 s, end at 11.8 s, 10 network chunks.

## 8. MCP testing (independent client) ⏳ production (§9.4 step 6)

1. Get a token: `curl -s -X POST https://<api>/api/eval/token -H 'content-type: application/json' -d '{"diet":"veg","allergens":[],"city":"Bengaluru"}'`
2. MCP Inspector (CLI): `npx @modelcontextprotocol/inspector --cli https://<api>/mcp --transport http --header "Authorization: Bearer <token>" --method tools/list`
3. Call a tool: add `--method tools/call --tool-name get_menu --tool-arg restaurant_id=R001`.
4. Cursor: `{"mcpServers":{"twiggy":{"url":"https://<api>/mcp","headers":{"Authorization":"Bearer <token>"}}}}`.

**OAuth limitation:** the server uses bearer tokens, not OAuth. Claude Desktop's built-in remote connectors and claude.ai custom connectors expect OAuth, so they cannot connect directly; Claude Desktop can use the `mcp-remote` bridge with `--header` (see `docs/MCP_TOOLS.md`). A pure MCP client cannot complete an order above ₹2,000 (approval is a user action in the app, by design).

---

## 9. Production

### 9.1 Production architecture and URLs

Same architecture as §1, with separate production resources. Nothing is shared with the preview except the Gemini API key (see §9.6).

| Component | Production | Preview (unchanged) |
|---|---|---|
| Web (Next.js + BFF) | https://twiggy-web-xi.vercel.app | https://twiggy-genie-preview-web.vercel.app |
| API (REST, `/mcp`, `/api/eval/token`) | https://twiggy-api-nu.vercel.app | https://twiggy-genie-preview-api.vercel.app |
| Agent (SSE) | https://twiggy-agent-blush.vercel.app | https://twiggy-genie-preview-agent.vercel.app |
| Database | Neon `twiggy-production` | Neon `twiggy-preview` |
| `AUTH_SECRET` | new, production-only | preview-only |
| Region | Vercel `sin1`, Neon aws-ap-southeast-1 (Singapore) | same |

Vercel production placeholder deployments (rollback targets until the first real release): web `dpl_3Pc6zMiji8md3YE1hETW2Dz23vc4`, API `dpl_86NXmy4Z8q12kLCDP5khkDuDrfWV`, agent `dpl_4kzGC53YE3q4jK8mdcV5K3jbHL3v`. The projects are not connected to Git, so a push never deploys.

### 9.2 Production environment variables ✅ configured (values never shown)

Set 2026-12-27 through the Vercel API, **target Production only**. Secrets are type *sensitive*: write-only, and their values cannot be read back from the dashboard, the CLI or the API.

| Variable | Service | Purpose | Sensitive | Unique to production |
|---|---|---|---|---|
| `APP_URL` | web, api, agent | public web origin (`https://twiggy-web-xi.vercel.app`) | no | yes (URL) |
| `API_URL` | web | server-side API base (`https://twiggy-api-nu.vercel.app`) | no | yes (URL) |
| `AGENT_URL` | web | server-side agent base (`https://twiggy-agent-blush.vercel.app`) | no | yes (URL) |
| `DATABASE_URL` | api, agent | Neon `twiggy-production` pooled connection | **yes** | **yes**, a different database |
| `AUTH_SECRET` | api, agent | signs session/bearer tokens (same value on both) | **yes** | **yes**, newly generated (48 random bytes) |
| `GOOGLE_API_KEY` | agent | Gemini API | **yes** | **no**: the same rotated key as the preview (§9.6) |
| `CORS_ORIGINS` | api, agent | allowed browser origin (the production web URL, exact) | no | yes (URL) |
| `MCP_URL` | agent | `https://twiggy-api-nu.vercel.app/mcp` | no | yes (URL) |
| `TRUST_PROXY` | api, agent | `true`: use Vercel's `X-Forwarded-For` | no | no |
| `LLM_PROVIDER` | agent | `google` | no | no |
| `GOOGLE_MODEL` | agent | `gemini-3.5-flash-lite` | no | no |
| `GOOGLE_BILLING_TIER` | agent | `free` | no | no |
| `ENABLE_EXPERIMENTAL_COREPACK` | web, api, agent | `1` | no | no |
| `TWIGGY_DB_SETUP_TARGET` | api | `production` lets a production API build migrate, seed and verify | no | **never stored as a Production variable**: passed once to the approved release build with `--build-env` (§9.3) |

Counts: web 4, api 6, agent 11. **Not set, by design:** `NODE_ENV` (§3), `DIRECT_DATABASE_URL` (derived from the pooled URL), `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`. The CSRF check of the web BFF uses the request host and `APP_URL`; the API and agent allow CORS only from `CORS_ORIGINS`.

### 9.3 Production database setup ✅ (executed 2026-12-27)

**How it runs.** The production API build sets up the production database, exactly as the preview build did. `scripts/vercel-db-setup.mjs` runs three steps:

1. `prisma migrate deploy`: applies the committed migrations (currently one, `20261225120000_init`). It never resets, drops or rewrites data. It uses a direct (non-pooled) connection derived from the pooled `DATABASE_URL`.
2. The catalog seed: **one transaction**, insert-or-update only. Either the whole catalog is applied or nothing is. It never deletes.
3. The verification against `data/source`: it must report 120 restaurants, 3,000 dishes and 0 mismatches.

**When it runs: one approved build only.** `TWIGGY_DB_SETUP_TARGET` is **not** stored as a Production variable. It is passed to the single approved API build with the CLI's one-time `--build-env` option:

```bash
vc deploy --prod --skip-domain --yes --logs --build-env TWIGGY_DB_SETUP_TARGET=production
```

The script runs only when **both** conditions hold:
- the build's `VERCEL_ENV` is `production` (a `--prod` deployment, including a staged one);
- `TWIGGY_DB_SETUP_TARGET=production` is set for that build.

Every other build skips it and logs `[db-setup] skipped`: later production builds, every preview build, and local builds. The project keeps no setting that could migrate or seed again by accident, so there is nothing to remove afterwards.

**Isolation.**
- Production builds receive only the Production `DATABASE_URL` (Neon `twiggy-production`).
- Preview builds receive only the Preview one.
- `vercel-db-setup.test.ts` checks that a preview target never runs in a production build, and vice versa.
- The development/evaluation database (`twiggy-genie`) is never configured on Vercel.

**Expected build log:**
- `[db-setup] production: apply migrations (pnpm db:migrate:deploy)`
- `… seed catalog (upsert only) …`
- `… verify catalog against data/source …`, reporting 120 / 3,000 / 0 mismatches
- `[db-setup] production: database ready.`

**Failure handling:**
- Any failed step exits non-zero and fails the build. A failed build is never served and is never promoted.
- If the migration succeeded but a later step failed, the database keeps the schema, and the seed transaction leaves either the whole catalog or none of it. Fix the cause and run the same command again: the migration is recorded once and the seed is idempotent.
- Neon Free keeps a **6-hour** point-in-time restore window (up to 1 GB of change history) and allows **1 manual snapshot**. There are no scheduled backups.

### 9.4 Staged release sequence ✅ (executed 2026-12-27; each future release needs approval)

Each service is released as a **staged production deployment**: `vercel deploy --prod --skip-domain`. It is a real production build, using the Production variables, but the production domain stays on the current deployment. The build is first tested at its own unique URL, then switched in with `vercel promote`, which moves the domain **without rebuilding**. The production domains (`twiggy-api-nu`, `twiggy-agent-blush`, `twiggy-web-xi`.vercel.app) are project domains, so `--skip-domain` leaves them on the current deployment until the promotion.

Release between **10:00 and 22:30 IST**. Outside the restaurants' opening hours, the order checks in the smoke test correctly fail with `RESTAURANT_CLOSED`.

**0. Prepare** (local only; changes nothing on Vercel or Neon):

```bash
# a clean export of the approved release commit: no .env, no untracked files
E=$(mktemp -d)/release && mkdir -p "$E"
git -C "<repository path>" archive <release-commit> | tar -x -C "$E"
# IDs: Vercel → Project → Settings → General (Project ID), or .vercel/project.json after `vercel link`
export VERCEL_ORG_ID=<vercel team id> VERCEL_TELEMETRY_DISABLED=1
vc() { npx --yes vercel@69.1.0 "$@" --scope <vercel team slug>; }
API=<twiggy-api project id>
AGENT=<twiggy-agent project id>
WEB=<twiggy-web project id>
cd "$E"
```

Each project's root directory, framework and Node version come from its project settings, exactly as for the preview deployments.

**1. API: staged build with the one-time database setup**

```bash
VERCEL_PROJECT_ID=$API vc deploy --prod --skip-domain --yes --logs \
  --build-env TWIGGY_DB_SETUP_TARGET=production
# prints the staged deployment URL -> U_API=https://twiggy-api-<hash>-<team-slug>.vercel.app
curl -s "$U_API/health"                  # {"status":"ok","service":"api"}
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$U_API/mcp" -H 'content-type: application/json' -d '{}'   # 401
```

Effect: the production database is migrated, seeded and verified (§9.3). `twiggy-api-nu` still serves the placeholder.

**2. Promote the API**

```bash
VERCEL_PROJECT_ID=$API vc promote "$U_API" --yes
curl -s https://twiggy-api-nu.vercel.app/health
```

Effect: `twiggy-api-nu` serves the API. The agent and web are still placeholders.

**3. Agent: staged build, check, promote** (no database step)

```bash
VERCEL_PROJECT_ID=$AGENT vc deploy --prod --skip-domain --yes      # -> U_AGENT
curl -s "$U_AGENT/health"                # {"status":"ok","service":"agent"}
VERCEL_PROJECT_ID=$AGENT vc promote "$U_AGENT" --yes
curl -s https://twiggy-agent-blush.vercel.app/health
```

The agent uses `MCP_URL=https://twiggy-api-nu.vercel.app/mcp`, which is why the API is promoted first.

**4. Smoke test against production** (API and agent, before the website goes live)

```bash
pnpm --filter @twiggy/evaluation smoke -- \
  --api https://twiggy-api-nu.vercel.app --agent https://twiggy-agent-blush.vercel.app \
  --app-url https://twiggy-web-xi.vercel.app
```

Expected: 33/33. **Production data it creates** (see "Smoke-test data" below).

**5. Web: staged build, check, promote**

```bash
VERCEL_PROJECT_ID=$WEB vc deploy --prod --skip-domain --yes        # -> U_WEB
curl -s -o /dev/null -w '%{http_code}\n' "$U_WEB/healthz"   # 200
curl -s -o /dev/null -w '%{http_code}\n' "$U_WEB/login"     # 200
VERCEL_PROJECT_ID=$WEB vc promote "$U_WEB" --yes
```

The staged web build already calls the promoted production API and agent. Its CSRF check accepts its own host, so `/login` works at the unique URL.

**6. Final verification**
- The health endpoints of all three production URLs.
- The manual checklist (§6) at https://twiggy-web-xi.vercel.app.
- The MCP check (§8) against `https://twiggy-api-nu.vercel.app/mcp`.
- Optional: the free WAF rule (below).

**Promote only once per service.** Re-running a step after its promotion creates a second production deployment, and on Hobby the placeholder is then no longer reachable by rollback (§9.5).

**Optional free WAF rule** (dashboard: `twiggy-api` → Firewall → New Rule). Hobby includes one rate-limit rule per project (IP key, fixed window 10 s – 10 min, 1,000,000 allowed requests included). Example rule:
- *Request path starts with `/api/eval/token` or `/mcp`*;
- *Rate limit, fixed window 60 s, 120 requests, key IP*;
- *429*.

Without a payment method it cannot bill.

**Generated deployment URLs: security considerations.**

- *Unique URLs* (`twiggy-<app>-<hash>-<team-slug>.vercel.app`): every deployment, staged or not, is reachable at its own unique URL. Deployment Protection is off, as required for evaluators. A staged build is therefore publicly reachable **before** its promotion, by anyone who knows its URL. It runs the production code against the production database, with the same authentication: everything except `/health`, `/api/eval/token` and `/api/auth/*` needs a valid bearer token. Do not share staged URLs.
- *The generated production URLs* (`twiggy-<app>-<team-slug>.vercel.app`) always point to the **latest production deployment**, including a staged one that is not promoted yet. They are not the published URLs: only the `-nu`, `-blush` and `-xi` domains are used and documented.
- Old deployments stay reachable at their unique URLs until they are deleted (production retention: 30 days, 10 most recent kept). After a rollback, the bad deployment remains reachable at its unique URL; delete it if it must not be reachable.
- Preview deployments use only Preview variables and the preview database. Promoting a preview to production would **rebuild** it with Production variables. This procedure never does that; it builds production directly from the release commit.

**Smoke-test data created in production.** Step 4 writes to `twiggy-production`:
- a few evaluation users with their access tokens, created through `/api/eval/token` (no sign-up accounts);
- their carts and cart items;
- one order placed through MCP, with its confirmation and status events, then cancelled;
- an above-₹2,000 checkout preview: a confirmation that requires approval. `place_order` is refused, so no order is created;
- one conversation with its messages, from the real Gemini chat message (plus an empty conversation used for the isolation check).

These rows belong only to the smoke-test users; no other user can see them (isolation is one of the checks). They don't affect the catalog. The chat message uses a few requests of the Gemini Free Tier daily quota, which the preview shares. Leave the rows as release evidence, or remove those users later only with a separate, approved cleanup.

### 9.5 Rollback

**Application (domains only, instant).** Roll back in the order web, agent, API, so the website never calls a missing API:

```bash
VERCEL_PROJECT_ID=$WEB   vc rollback dpl_3Pc6zMiji8md3YE1hETW2Dz23vc4 --yes   # placeholder
VERCEL_PROJECT_ID=$AGENT vc rollback dpl_4kzGC53YE3q4jK8mdcV5K3jbHL3v --yes   # placeholder
VERCEL_PROJECT_ID=$API   vc rollback dpl_86NXmy4Z8q12kLCDP5khkDuDrfWV --yes   # placeholder
```

Rollback limitations:
- **Hobby can roll back only to the immediately previous production deployment.** For the first release that is the placeholder. After a second promotion of a service, its placeholder is no longer a rollback target.
- **A rollback does not rebuild.** The restored deployment keeps the variables it was built with.
- **After a rollback, Vercel stops assigning production domains automatically.** Later releases must be promoted explicitly (`vercel promote`), which this procedure always does. Promoting also restores the automatic assignment.
- **Only one rollback or promotion runs per project at a time.** A new rollback is rejected with 409 while one is in progress; a job is treated as stale after 3 minutes.
- **The placeholders were created on 2026-12-27.** With production retention at 30 days (10 most recent kept), release within that window, or a rollback target may be deleted.

**Staged build that fails its checks:** do not promote it. The domain never moved, so there is nothing to roll back. A failed build is never served.

**Database.** A rollback of the app does **not** roll back the database. That is safe here: the migration only adds tables and the seed only inserts or updates. The placeholder does not use the database at all. If data must be restored:
- use Neon's instant restore on `twiggy-production`, which can go back up to 6 hours on Free; or
- create a branch from an earlier time and point the Production `DATABASE_URL` at it (a variable change, then redeploy).

Never restore from the preview or development database.

**Secrets.**
- To revoke every session, replace `AUTH_SECRET` on **both** the API and the agent (Production), then redeploy both.
- To rotate the Gemini key, replace `GOOGLE_API_KEY` on the agent and redeploy it.

### 9.6 Security checklist

| # | Check | State |
|---|---|---|
| 1 | Separate production database, credentials and host from preview and development | ✅ verified (different hosts, empty database) |
| 2 | New production `AUTH_SECRET`, never copied from preview or local | ✅ freshly generated, stored as *sensitive* |
| 3 | Secrets stored as *sensitive* (write-only) and only on the Production target | ✅ |
| 4 | No `NODE_ENV`, `OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY` | ✅ |
| 5 | CORS: exact production web origin; BFF CSRF origin check | ✅ |
| 6 | Session cookie `HttpOnly; Secure; SameSite=Strict`; the token never reaches browser JS | ✅ verified on the preview |
| 7 | Web security headers (HSTS from Vercel, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`) | ✅ verified on the preview. No Content-Security-Policy yet (recommended; needs nonces and its own validation) |
| 8 | User IDs always come from the verified token, never from the LLM or MCP arguments | ✅ (code and tests) |
| 9 | Single-use confirmations; orders above ₹2,000 need in-app approval | ✅ (tests, smoke, browser acceptance) |
| 10 | Opening hours and dietary/allergen guardrails enforced | ✅ |
| 11 | Clean `git archive` deploys (no `.env`, not Git-connected) | ✅ procedure; `.env` untracked |
| 12 | Separate Gemini key/project for production | ⏳ recommended: today production shares the preview key and its Free Tier quota (500 requests/day). Create a second key in a **separate** Google AI Studio project (quota is per project), then replace `GOOGLE_API_KEY` on the agent's Production target |
| 13 | Auth rate limit behind the BFF | ⏳ decision: every browser sign-in reaches the API from the web function's IP, so `RATE_LIMIT_AUTH_PER_MINUTE=10` is shared by all users (per API instance). Consider 60 for production |
| 14 | Optional WAF rule on `twiggy-api` | ⏳ optional |

### 9.7 Cost

$0. Vercel Hobby (3 projects), Neon Free (3 of 100 projects; each has 100 compute-hours/month, 1 GB storage, 5 GB egress) and the Gemini Free Tier. None of them has a payment method, so overage pauses or suspends the service; it never bills. Do not add a payment method or upgrade.

## 10. Free-tier limitations (known and accepted)

- **Rate limits are per function instance (option A).** `@fastify/rate-limit` keeps counters in memory; Vercel may run several instances, so a client can get more than the configured limit in total. The optional WAF rule (§9.4) adds a platform-level IP limit. Behind the web server, all browser users reach the API from the web function's address and share its per-IP budget (e.g. sign-in 10/min per API instance).
- **Gemini request spacing is per instance** (4.1 s, for the 15 requests/minute Free Tier quota). Several busy agent instances could exceed it; the result is a 429 and a failed chat turn (never a charge, never a model switch).
- **Gemini Free Tier: 15 requests/minute, 500/day.** A chat message uses about 3–8 requests, so roughly **60–150 chat messages per day** across all users. Free Tier content may be used by Google to improve its products; only send test data.
- **"One reply at a time per conversation" is per instance.** Two simultaneous messages in one conversation could both run on different instances; order placement still cannot duplicate (single-use confirmation + idempotency key derived from it).
- **Vercel Hobby:** 300 s per request (a chat message takes ~5–25 s), 2 GB memory per instance, 4 active-CPU-hours and 360 GB-hours of memory per month, 1 hour of runtime logs. Vercel describes Hobby as being for personal, non-commercial use: check its terms for your use.
- **Cold starts:** the first request after idle builds the app (~1–2 s) and may wake Neon (sub-second).
- **Opening hours stay enforced.** R001 / D0001 (the hidden-test examples) refuse orders outside 10:00–23:00 IST. If evaluators test at night IST, they will see `RESTAURANT_CLOSED`; this is correct behavior and is not changed.

## 11. Troubleshooting

| Symptom | Likely cause |
|---|---|
| Every preview URL shows a Vercel login page; the web app shows "service unavailable" | Deployment Protection still on (§5.4) |
| `500 SERVICE_UNAVAILABLE` from API/agent | a required variable missing or invalid: Vercel runtime logs list the variable **names** |
| Agent turns fail with `LLM_RATE_LIMITED` | Gemini Free Tier quota (per minute or per day) |
| Agent turns fail with `MCP_UNAVAILABLE` | `MCP_URL` wrong, or API protected/unreachable |
| 401 on every chat request | different `AUTH_SECRET` on API and agent |
| Build: `NODE_TYPESCRIPT_ERROR` | the project uses the Fastify zero-config preset: keep `framework: null` from `vercel.json` (§1) |
| Build uses the wrong pnpm | `ENABLE_EXPERIMENTAL_COREPACK=1` missing |
| `[db-setup] skipped` on a preview build | `TWIGGY_DB_SETUP_TARGET=preview` not set on the API's Preview environment |
