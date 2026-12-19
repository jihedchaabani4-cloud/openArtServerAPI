# ADR-0020: Public-Seam Testing, Boundary Fakes, and Rule R20

- **Status:** Accepted
- **Date:** 2026-12-19
- **Supersedes / Updates:** Establishes test boundary enforcement (`Rule R20`) alongside `docs/adr/0018-v1-domain-consolidation-and-dormant-billing.md` and `docs/adr/0019-unified-standalone-workspace-system.md`.

## Context

An audit of `tests/` revealed systemic coupling and blind spots that erode refactoring safety and hide real runtime defects:

1. **Massive Internal Coupling:** Across **48 test files** (~**61,869 LOC**), tests contain **225+ direct `internal/**` imports** into `src/systems/*/internal/**` (plus `src/container.js` and `fs.readFileSync` source checks). Refactors break test internals even when public contracts stay identical.
2. **Real Bugs Hidden by Mocks:**
   - A unit test triggers a **live Google network call** instead of staying hermetic.
   - Heavy mocking hid a **`rateLimit` insurance bypass** in middleware wiring.
   - `ExecutionEngine.js:492` gates `verifyInput` behind `this.executor instanceof WorkflowExecutor`, so injecting a mock executor silently skips input validation.
3. **Silent Skips in `scripts/gate.cjs`:** `gate.cjs` invoked `npm test` via `shell: true` and only parsed `skipped <N>` from the summary without failing on skipped tests or checking Node's `﹣ ` suite-skip lines (which mask entire skipped `describe` blocks).
4. **Dormant Billing Drag:** Per ADR-0018, `src/systems/billing/` is unwired at runtime, yet its 6 test files (including a conditionally skipped Postgres integration suite) ran on every default `npm test` invocation.

## Decision

We standardize `apiOpenArt` on **public-seam-only testing backed by reusable relational boundary fakes**, mechanically enforced by **Rule R20**:

1. **Public Seams Only (`Rule R20`):** Every file under `tests/systems/<active>/**` may test a system **only** through `#<system>/api` (HTTP via real Express router) and `#<system>/tools` (public programmatic DTOs/factories), plus pure shared helpers (`#shared`). `Rule R20` in `scripts/arch-check.cjs` forbids:
   - Static or dynamic imports from `src/systems/*/internal/**` or `#<system>/internal/**`
   - Imports from `src/container.js` or `#container`
   - `fs.readFileSync` / `readFile(` source-inspection calls
   - `process.exit(` calls inside test files
   - `arch-baseline.json` remains strictly `{}` (zero ratchet exceptions). Progressive rollout is tracked via `R20_PENDING_SYSTEMS` in `scripts/arch-check.cjs`, which shrinks to an empty set (`new Set()`) at Wave 5.
2. **Single Relational Boundary Fakes (`tests/helpers/`):** Replace ad-hoc per-test stubbing with shared stateful boundary fakes that model ownership, relational links, cascades, status guards, and cursor pagination faithfully. Every fake header must explicitly state what it does **not** prove (SQL locking, RLS, triggers, FK cascades, Redis Lua atomicity).
3. **Dormant Billing Quarantine & Opt-In Integration (`package.json`):**
   - `npm test` runs explicit cross-platform globs covering `tests/architecture/`, `tests/shared/`, and the 5 active systems (`generation`, `identity`, `models`, `workflow-engine`, `workspace`), excluding dormant `tests/systems/billing/`.
   - `npm run test:billing` runs `tests/systems/billing/*.test.js` explicitly while billing stays dormant (ADR-0018).
   - `npm run test:integration` isolates live Postgres/Redis integration tests (currently `tests/systems/billing/walletPostgresIntegration.test.js`).
4. **Hardened `scripts/gate.cjs`:**
   - Resolves active test files directly from `package.json` and spawns `process.execPath` directly (no `shell: true`).
   - Scans both staged and unstaged git diffs for secrets.
   - Parses both `skipped <N>` summary counts and Node `﹣ ` / `# SKIP` lines, **failing the gate** if any test or `describe` suite in the active suite is skipped.

## Approved Seam Table

| Area | Public Seam(s) | What It Catches | What It Intentionally Misses (Covered Elsewhere) |
| --- | --- | --- | --- |
| `architecture` | `scripts/arch-check.cjs`, OpenAPI/Postman generators, `src/container.js` / route audits | Rule regressions (R1–R20), cycles, DI wiring errors, OpenAPI/Postman drift | Runtime DB/Redis failures, HTTP payload semantics |
| `shared` | `#shared`, `#shared/redis` | Config parsing, error normalization, pure utility edge cases, lazy Redis wiring | Live Redis network behavior & failover |
| `workspace` | `#workspace/api` (HTTP via real Express + `testHttpServer.js` <!-- no-check -->), `#workspace/tools` (`createWorkspaceSystem` + `inMemoryWorkspaceFake.js` <!-- no-check -->) | Auth/ownership enforcement, upload validation, media/character/element/asset/folder/trash invariants, pagination, orphan cleanup | Real Postgres SQL/RPC locking, RLS policies, FK cascades, real Supabase Storage network I/O |
| `generation` | `#generation/api`, `#generation/tools` (with fake workspace/workflow/queue ports) | Intake validation, pending media creation & compensation, dispatch/worker failure handling, stale sweep, moderation/safety | Live BullMQ/Redis broker durability, live AI provider HTTP APIs |
| `workflow-engine` | `#workflow-engine/tools` (with fake model execution & adapter ports) | Graph compilation, input validation, DAG execution order, skill loading, error propagation, standalone Rule R18 boundary | Live LLM/image provider responses, worker queue retries |
| `models` | `#models/api`, `#models/tools` (with injected transport/provider stubs) | Manifest validation, pricing/mapping, parameter schemas, error handling, prompt helper behavior | Live Google/Fal/OpenAI/Runway/HF provider calls & quotas |
| `identity` | `#identity/api`, `#identity/tools` (with fake auth/ownership/rate-limit stores) | Auth fail-closed 401s, ownership resolution, real `rateLimit` middleware behavior, error status mapping | Live Supabase Auth JWT issuance, distributed Redis rate-limit Lua scripts |

*(Dormant `billing` remains quarantined to `npm run test:billing` and `npm run test:integration` until re-enabled per ADR-0018.)*

## Consequences

- Refactors inside any `src/systems/<sys>/internal/**` folder stop breaking tests unless a public contract changes.
- Zero live external network calls, zero `process.exit()` hangs, and zero silent skips can slip past `npm run gate`.
- Honest distinction between fast hermetic boundary-fake tests (`npm test`) and opt-in real infrastructure verification (`npm run test:integration`).

## 5-Wave Rollout

1. **Wave 1 (Harness & Enforcement):** Explicit `package.json` scripts (`test`, `test:billing`, `test:integration`), hardened `scripts/gate.cjs`, `Rule R20` with `R20_PENDING_SYSTEMS = {"workspace", "generation", "workflow-engine", "models", "identity"}`, reusable `inMemoryWorkspaceFake.js` & `testHttpServer.js` <!-- no-check -->, production testability seam fixes (e.g., `ExecutionEngine.js:492`), and this ADR.
2. **Wave 2 (`workspace`):** Rebuild `tests/systems/workspace/` strictly on `#workspace/api` + `#workspace/tools` and remove `"workspace"` from `R20_PENDING_SYSTEMS`.
3. **Wave 3 (`generation`):** Rebuild `tests/systems/generation/` strictly on `#generation/api` + `#generation/tools` and remove `"generation"` from `R20_PENDING_SYSTEMS`.
4. **Wave 4 (`workflow-engine` + `models` + opt-in integration):** Rebuild both suites on public seams (eliminating live Google calls and `readFileSync` checks), add opt-in DB integration tests as needed, and remove `"workflow-engine"` and `"models"` from `R20_PENDING_SYSTEMS`.
5. **Wave 5 (`identity` + Final Lock):** Rebuild `tests/systems/identity/` on `#identity/api` + `#identity/tools` (covering real `rateLimit` behavior) and remove `"identity"` so `R20_PENDING_SYSTEMS` is empty (`0` pending systems, `arch-baseline.json` = `{}`).
