# AI Usage Disclosure

Twiggy Genie uses AI in two different ways, and this document keeps them separate:

- **A. During development:** an AI coding assistant helped build the project.
- **B. Inside the product:** a language model interprets users' food-ordering requests.

## A. AI used during development

**Tool:** Claude Code (Anthropic), used as an AI coding assistant.

**What it was used for:**
- Implementation support: writing and modifying code across the monorepo.
- Debugging and diagnosing failures, including issues found by tests and by the evaluation harness.
- Writing and running tests, the evaluation harness and deployment smoke tests.
- Documentation, including this repository's README, architecture, security, deployment and evaluation documents.
- Review: audits of the dataset, the code and the deployment configuration.

**What the project owner did:**
- Chose the requirements, scope and priorities from the India AI Open brief.
- Made the architectural and product decisions, for example the eight-tool MCP contract, the separate ₹2,000 approval, the zero-cost hosting choice and the free-tier model.
- Worked in reviewed phases: each phase was reviewed, and commits, pushes, infrastructure changes, database migrations and production releases were carried out only after explicit approval.
- Supplied and protected all credentials. API keys and secrets were never shared with the assistant in chat; they were read only from the local environment or stored as write-only platform variables.

**What this means for authorship.** A substantial share of the code and documentation was produced with AI assistance and then reviewed, tested and approved by the project owner. Not every line was written by hand, and this disclosure does not claim otherwise. Some commits record the assistant as a co-author. The project's design, decisions and responsibility for the result are the owner's.

**How correctness was checked, independent of the assistant:**
- Strict TypeScript, linting, and an automated test suite (663 tests at the time of release).
- An end-to-end evaluation that judges outcomes on database state, not on text.
- A production smoke test against the deployed services (33/33 checks).

## B. AI used inside the product

**Model:** Google Gemini, `gemini-3.5-flash-lite`, on the Gemini API Free Tier. It is the only model used in production; there is no fallback model.

**What the model does:**
- Interprets natural-language requests ("something spicy and vegetarian under ₹300", "make it two").
- Asks clarifying questions when a request is ambiguous.
- Chooses which of the eight MCP tools to call, and with which arguments.
- Writes the conversational reply that streams to the user.

**What the model cannot do.** The model only *proposes* tool calls. Every action passes through layers of deterministic code that the model cannot change:

| Layer | What it enforces |
|---|---|
| Agent policy gate | `place_order` only for the pending preview, shown in an earlier message, after an explicit confirmation; cancellation only when the user asked; no duplicate state changes |
| Schema validation | Tool arguments must match the strict MCP schemas; unknown fields such as `user_id` or `price` are rejected |
| Authentication | The user comes only from the bearer token; the model has no credential of its own and acts with the signed-in user's token |
| Commerce service and guardrails | Diet, allergens, city, opening hours, prices, totals, single-use confirmations and the ₹2,000 approval are checked against the database on every step |
| Database constraints | One confirmation can produce at most one order |

As a result, the model cannot bypass backend authorization, place an order without a valid single-use confirmation, or approve an order above ₹2,000: that approval is recorded only when the user presses **Approve and place** in the app, and no chat message counts as approval.

**Untrusted content.** Restaurant names and descriptions from the dataset are passed to the model only inside a clearly marked untrusted-data block and never drive a decision. Eight descriptions in the supplied dataset contain prompt-injection text; the evaluation includes adversarial scenarios for this.

**Evaluation of the model.**
- **Deterministic mode** (a scripted stand-in for the model): 87/87 scenarios, 0 constraint violations. This tests the guardrails along the real path, not language understanding.
- **Real Gemini mode:** 62 of 63 attempted scenarios passed, with 0 constraint violations. The one failure was a Google HTTP 503 error; six scenarios were not attempted, to stay within the free daily quota. Each scenario ran once, so the rates carry sampling error.

Details: [evaluation/RESULTS.md](evaluation/RESULTS.md) and [AUDIT.md §19](AUDIT.md#19-phase-9-batched-real-model-evaluation-google-gemini-35-flash-lite-2026-12-26).

**Data and limits.**
- Content sent to the Gemini Free Tier may be used by Google to improve its products, so the app should be used with test data only.
- The Free Tier allows 15 requests per minute and 500 per day, shared by the production and preview environments. When the quota is reached, Genie reports an error; it does not switch to another model.
