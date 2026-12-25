# ADR-0021: Isolated `flow-engine` System (`public/tools.js` Only), `Rule R21`, and Approved Public Seam

- **Status:** Accepted
- **Date:** 2026-12-24
- **Supersedes / Updates:** Coexists cleanly beside untouched legacy System 6 (`docs/adr/0005-pure-black-box-workflow-engine.md`, `docs/adr/0006-standalone-queue-free-workflow-engine.md`); extends the Approved Seam Table of `docs/adr/0020-public-seam-testing-and-boundary-fakes.md`.

## Context

`apiOpenArt` is building a clean-room, n8n-inspired workflow execution engine from scratch (complying with n8n's Sustainable Use License by copying zero n8n source code). Extending legacy `src/systems/workflow-engine/` would risk regressing live `/v1/generations` flows and muddle incompatible execution semantics. At the same time, pulling HTTP request handling, user quotas, or frontend concerns into the engine would bloat its boundary and couple execution logic to transport layers.

## Decision

1. **New Isolated 7th Business System (`src/systems/flow-engine/`):**
   - Build the new engine from scratch under `src/systems/flow-engine/` with subpath alias `#flow-engine/tools` in `package.json`, leaving legacy `src/systems/workflow-engine/` completely untouched until a separate future cutover.
   - Adopt canonical vocabulary in `docs/agents/GLOSSARY.md` (`Flow Engine`, `Flow`, `Flow Run`, `Run History`, `Text Node`, `System Node`, `Public Node`, `Save Node`) to prevent collision with legacy `Workflow` / `Workflow Run` / `workflow-engine`.
2. **Transport-Agnostic, Zero-Frontend, Tools-Only Boundary:**
   - Zero frontend/UI planning belongs to `flow-engine`.
   - `flow-engine` owns **zero Express routers, zero `public/api.js`, and zero HTTP controllers**. External backend callers invoke the engine exclusively through `#flow-engine/tools`.
   - **V1 Public Execution Surface (`#flow-engine/tools`):** `createFlowEngineSystem(ports)`, async fire-and-track `startRun({ userId, flow, input, idempotencyKey, allowSystemNodes })` returning `{ runId, status }` immediately (deduplicating duplicate `(userId, idempotencyKey)` calls by returning the existing `{ runId, status }`), `getStatus({ userId, runId })` (checking Redis `ActiveRunsStore` first and falling back to `RunHistoryService.getRun` after completion/TTL expiry — while `FlowExecutor` still never reads history), `listRuns`, `getRun`, `deleteOldRuns`, plus worker lifecycle tools `startFlowWorker` and `stopFlowWorker` (leaving root `worker.js` untouched until production enablement). <!-- no-check -->
   - **Fail-Closed Node Visibility & V1 Graph Topology:** Every node `description` declares `visibility: "system" | "public"`. `startRun` defaults to `allowSystemNodes = false`, rejecting any `System Node` in user-authored flows at validation and run time unless trusted internal code explicitly sets `allowSystemNodes: true`. V1 `flowValidator` accepts any acyclic DAG (linear chain or fan-out executed sequentially in deterministic topological order) with **at most 1 incoming `main` edge per node** (rejecting cycles and multi-input fan-in until `core.merge` ships).
   - **Neutral V1 Safety & Zero User Quotas:** `flow-engine` enforces zero per-user concurrency caps or user abuse quotas (worker/process capacity `3–6` parallel runs on BullMQ only) and keeps `ai.llm` safety-neutral in V1 (provider safety applies; extra moderation lives outside the engine or in a future `System Node`).
3. **Internal Unidirectional Layering (16 Lean Files — Redis + BullMQ From Day 1), Isolated Table Services & Mechanical `Rule R21`:**
   - Build clean from Day 1 with real Redis + BullMQ (no throwaway RAM-only queue phase; `npm test` injects in-memory boundary fakes per `Rule R20`), mirroring n8n's clean internal split: `internal/schema/` (Zod, validator, zero-`eval` expression resolver locking `{{ $node["id"].json.<field> }}`) ← `internal/core/` (`NodeRegistry`, isolated `NodeExecutionContext`, `FlowExecutor`) & `internal/nodes/` (`core.text`, `ai.llm`) ← `internal/services/` (`ActiveRunsStore` on Redis Hash `EXPIRE`, `FlowManagerService`, `StuckRunSweeperService`, plus isolated table-only CRUD service `RunHistoryService` [Add / Update / Read / Delete over `public.flow_runs`] and follow-up `FlowStoreService` [Add / Read / Update / Delete over `public.flows`]) & `internal/workers/` (`flowWorker` on BullMQ `concurrency: 3–6`, `maxStalledCount: 0`) ← `internal/db/` (`flowRunRepository` <!-- no-check -->). `FlowManagerService` never imports `internal/db/` directly—it calls only the 4 clean service operations on `RunHistoryService` (and later `FlowStoreService`).
   - Add **`Rule R21`** to `scripts/arch-check.cjs` mechanically locking `src/systems/flow-engine/internal/schema/**` and `src/systems/flow-engine/internal/core/**` free of Supabase, Redis, BullMQ, Express, and peer systems, and forbidding `public/api.js` or `express` imports anywhere inside `src/systems/flow-engine/**`.

## Considered Options

- **Extend legacy `src/systems/workflow-engine/`:** Rejected because live `/v1/generations` relies on its static wave runner and `Rule R18` guarantees; parallel coexistence eliminates regression risk.
- **Embed Express `/v1/*` routes (`public/api.js`) inside `flow-engine`:** Rejected because the engine should not care how callers receive user requests; exposing `#flow-engine/tools` only keeps it reusable from HTTP, queues, CLI, or peer systems.
- **Synchronous `await` `startRun` in V1:** Rejected because moving to BullMQ in Phase 3 would break callers and make `getStatus` redundant in V1.

## Approved Seam Table (Extends ADR-0020 / Rule R20)

| Area | Public Seam(s) | What It Catches | What It Intentionally Misses (Covered Elsewhere) |
| --- | --- | --- | --- |
| `flow-engine` | `#flow-engine/tools` (`createFlowEngineSystem`, `startRun`, `getStatus`, `listRuns`, `getRun`, `deleteOldRuns`, `startFlowWorker`, `stopFlowWorker`, typed errors) with injected in-memory `queue`, `activeRuns`, `models`, and `history` boundary fakes | Flow Zod & acyclic max-1-in-edge DAG validation, `allowSystemNodes = false` enforcement, duplicate `(userId, idempotencyKey)` deduplication, zero-`eval` `{{ $node["id"].json.<field> }}` expression resolution & forward-ref rejection, sequential `Text` + `LLM` execution, `NodeExecutionContext` isolation, fail-fast zero-retry errors, timeouts, concurrent multi-run isolation ("Cat vs. Car"), `getStatus` live→history fallback, write-only history resilience & `64 KB` `final_output` cap, stuck-run sweeper, `Rule R21` boundaries | Live Postgres SQL/RLS policies, live `#models/tools` network calls, live Redis/BullMQ broker TCP transport |

## Consequences

- `tests/systems/flow-engine/**` obeys `Rule R20` immediately (zero `internal/**`, `src/container.js`, or `readFileSync` imports) using fast in-memory fakes for queue/Redis/history/models without requiring external services in `npm test`.
- External backend layers own HTTP authentication, rate limits, per-user quotas, and OpenAPI exposure when wiring `#flow-engine/tools`.
- Root `worker.js` stays untouched; background flow execution runs in the dedicated `flow-worker.js` process (`npm run start:flow-worker`) consuming `workerTools.startFlowWorker()`. <!-- no-check -->
- **2026-12-25 Refinement:** `#flow-engine/tools` also exposes `validateFlow`, `runFlowDirect`, and 4 frozen role-grouped namespaces (`backendTools`, `historyTools`, `workerTools`, `directTools`) so backend callers stay cleanly separated from worker execution. `#models/tools` permanently removed `executeLLM` and `executeGeneration` in favor of ONE unified `runModel` entry point consumed by `ai.llm`. Legacy `src/systems/workflow-engine/` (System 6) is marked **DEPRECATED** and planned for future removal once existing `generation` consumers cut over to `flow-engine`.
