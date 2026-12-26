# Twiggy Genie — Zero-Cost Deployment (Vercel Hobby + Neon Free)

> **Status (2026-12-26): prepared, NOT deployed.** No Vercel or Neon resource has
> been created, nothing has been committed or pushed, and no preview or
> production deployment exists yet. Every step below marked ⏳ still needs your
> explicit authorization. Steps marked ✅ were executed locally.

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
| pnpm | 12.30.1, from the root `packageManager` field via Corepack: set `ENABLE_EXPERIMENTAL_COREPACK=1` in every project |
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
| `NODE_ENV` | no | `production` |
| `APP_URL` | no | the web URL (preview: its branch URL; production: `https://twiggy-web.vercel.app` or your production alias) |
| `API_URL` | no | the API URL of the same environment |
| `AGENT_URL` | no | the agent URL of the same environment |
| `ENABLE_EXPERIMENTAL_COREPACK` | no | `1` |

### twiggy-api

| Variable | Secret? | Value |
|---|---|---|
| `DATABASE_URL` | **secret** | Neon **pooled** connection string of that environment's database (`…-pooler…neon.tech…?sslmode=require`) |
| `DIRECT_DATABASE_URL` | **secret**, optional | Neon direct string; if unset, migrations derive it from the pooled one |
| `AUTH_SECRET` | **secret** | a NEW random value (≥ 32 chars) per environment, never your local one. Generate: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `NODE_ENV` | no | `production` |
| `APP_URL` | no | the web URL of the same environment |
| `CORS_ORIGINS` | no | the web URL (exact; never `*`) |
| `TRUST_PROXY` | no | `true` (safe on Vercel only: Vercel overwrites `X-Forwarded-For` with the client IP and does not forward client-supplied values) |
| `TWIGGY_DB_SETUP_TARGET` | no | `preview` on the Preview environment only; `production` on Production **only after the production database is approved** (see §4) |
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
| `NODE_ENV` | no | `production` |
| `APP_URL` | no | the web URL |
| `CORS_ORIGINS` | no | the web URL |
| `TRUST_PROXY` | no | `true` |
| `ENABLE_EXPERIMENTAL_COREPACK` | no | `1` |

**Never set** `OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY` on any project. There is no provider fallback.

---

## 4. Neon Free databases ⏳

Two **separate** Neon Free projects, neither of them the existing development/evaluation database:

| Neon project | Used by | Notes |
|---|---|---|
| `twiggy-preview` | Vercel **Preview** environment | created and seeded by the first preview build; disposable |
| `twiggy-production` | Vercel **Production** environment | created only after production is approved |

1. ⏳ In Neon (Free plan, no card), **New project**, region **AWS Asia Pacific (Singapore)** if offered (closest to `sin1`), Postgres default.
2. ⏳ **Connect** → copy the **pooled** connection string (host contains `-pooler`) → `DATABASE_URL`. Optionally copy the direct one → `DIRECT_DATABASE_URL`.
3. Prisma uses the pooled endpoint through `@prisma/adapter-pg` (a small `pg` pool per function instance; Neon's pooler absorbs many instances). The current development database already uses a Neon pooled endpoint, so every database test has run through the same kind of pooler.
4. ⏳ **Migrations and seed run inside the API project's build**, only when the build's `VERCEL_ENV` equals `TWIGGY_DB_SETUP_TARGET` (`scripts/vercel-db-setup.mjs`): `prisma migrate deploy` (applies the one committed migration; never resets or drops), the catalog seed (insert-or-update only; never deletes), and the verification against `data/source` (120 restaurants, 3,000 dishes, 0 mismatches). Any failure fails the build. A preview build can never touch the production database (different credentials per environment *and* the target check), and setting nothing skips it.
5. ⏳ Verify: the API build log shows `[db-setup] … database ready.` and `db:verify` reports 120 / 3,000 with 0 mismatches.

Neon Free limits (per project): 100 compute-hours/month, 1 GB storage, 5 GB egress/month, suspends after 5 minutes idle (sub-second wake-up). Exceeding them suspends the project; nothing is charged.

---

## 5. Preview deployment steps ⏳ (all need your authorization)

1. ⏳ Commit (Phase 9 work first, then Phase 10) and push to `github.com/aditisonkar12/twiggy-genie` on a branch such as `deploy/preview`.
2. ⏳ Create the `twiggy-preview` Neon project (§4).
3. ⏳ In Vercel (Hobby, no card): **Add New → Project → Import** the repository **three times**, once per root directory (`apps/web`, `apps/api`, `apps/agent`). The framework preset is read from each `vercel.json`.
4. ⏳ **Deployment Protection** (Settings → Deployment Protection) on **all three** projects: set **Vercel Authentication** to **Disabled** for the preview test. Otherwise Vercel puts a login wall in front of every preview URL, and the web server's calls to the API/agent (and MCP clients) are blocked. The API and agent still require bearer tokens.
5. ⏳ Enter the **Preview**-scoped variables of §3 in each project, using the branch URLs (`https://<project>-git-<branch>-<scope>.vercel.app`) for `APP_URL`, `API_URL`, `AGENT_URL`, `MCP_URL`, `CORS_ORIGINS`. Set `TWIGGY_DB_SETUP_TARGET=preview` on the API project's Preview environment.
6. ⏳ Push again (or redeploy) so all three preview builds use the variables. Order does not matter; the API build sets up the preview database.
7. ⏳ **Firewall (free, optional):** on `twiggy-api`, one WAF rate-limit rule (Hobby allows one per project): *Request path starts with `/api/eval/token` or `/mcp`* → *Rate limit, fixed window 60 s, e.g. 120 requests, key IP* → *429*.
8. ⏳ Run the automated smoke test against the preview (§7), then the manual checklist (§6).

---

## 6. Preview testing checklist ⏳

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

## 7. Automated smoke test (MCP + agent + security) ✅ locally / ⏳ preview

`apps/evaluation/src/smoke.ts` checks a running API and agent over HTTP, as an evaluator would: health; the exact eval-token body; MCP 401 without/with a forged token; `tools/list` (exactly 8 tools, **names, descriptions and schemas identical to the repository**); a full order through all 8 tools; non-confirmation refused; single-use confirmation; > ₹2,000 refused without approval; cancellation; cross-user `ORDER_NOT_FOUND` / 404; CORS; error responses without internals; one real Gemini chat message streamed as SSE with arrival timings.

```bash
# against the preview (creates evaluation users and orders in the PREVIEW database)
pnpm --filter @twiggy/evaluation smoke -- \
  --api https://<api-preview>.vercel.app --agent https://<agent-preview>.vercel.app --app-url https://<web-preview>.vercel.app
# add --no-llm to skip the one Gemini message
```

✅ Executed against the **locally built Vercel bundles** (`pnpm --filter @twiggy/evaluation smoke:bundles`, which runs the `vercel build` output outside the repository on a throwaway database schema, dropped afterwards): the full run (with one real Gemini message) passed **32/33**. The one failure was a bug in the smoke test itself: it re-used an emptied cart with `mode: "set"`. After fixing it, the re-run without the chat message passed **29/29**, including the > ₹2,000 refusal; the 4 chat/SSE checks had already passed in the full run. The agent's real-Gemini SSE stream arrived incrementally: first event at 0.6 s, end at 11.8 s, 10 network chunks.

## 8. MCP testing (independent client) ⏳

1. Get a token: `curl -s -X POST https://<api>/api/eval/token -H 'content-type: application/json' -d '{"diet":"veg","allergens":[],"city":"Bengaluru"}'`
2. MCP Inspector (CLI): `npx @modelcontextprotocol/inspector --cli https://<api>/mcp --transport http --header "Authorization: Bearer <token>" --method tools/list`
3. Call a tool: add `--method tools/call --tool-name get_menu --tool-arg restaurant_id=R001`.
4. Cursor: `{"mcpServers":{"twiggy":{"url":"https://<api>/mcp","headers":{"Authorization":"Bearer <token>"}}}}`.

**OAuth limitation:** the server uses bearer tokens, not OAuth. Claude Desktop's built-in remote connectors and claude.ai custom connectors expect OAuth, so they cannot connect directly; Claude Desktop can use the `mcp-remote` bridge with `--header` (see `docs/MCP_TOOLS.md`). A pure MCP client cannot complete an order above ₹2,000 (approval is a user action in the app, by design).

---

## 9. Production deployment ⏳ (separate, explicit approval required)

1. ⏳ Create the `twiggy-production` Neon project (§4).
2. ⏳ Enter the **Production**-scoped variables (§3) with production URLs, a NEW `AUTH_SECRET` (shared by API and agent), the production `DATABASE_URL`, and `TWIGGY_DB_SETUP_TARGET=production` on the API project.
3. ⏳ Decide Deployment Protection for production (production domains are public by default).
4. ⏳ Merge to the production branch (or promote the tested preview). The API build migrates, seeds and verifies the production database.
5. ⏳ Re-run the smoke test and the checklist against production.

## 10. Free-tier limitations (known and accepted)

- **Rate limits are per function instance (option A).** `@fastify/rate-limit` keeps counters in memory; Vercel may run several instances, so a client can get more than the configured limit in total. The optional WAF rule (§5.7) adds a platform-level IP limit. Behind the web server, all browser users reach the API from the web function's address and share its per-IP budget (e.g. sign-in 10/min per API instance).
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
