# Next-Generation Workflow Engine — Master Architectural Context (`apiOpenArt`)

> **Document Role & Dual Audience:** This is the single, exhaustive, 360-degree architectural handbook and master reference context for designing and building a **brand-new, clean-room, multi-tenant n8n-style workflow engine from scratch** as an isolated **7th Business System** inside `apiOpenArt`.
> - **For Engineers & Founders:** An evergreen, self-contained architectural blueprint consolidating the confirmed **V1 Scope & Decisions Log** alongside the complete post-V1 backend engine reference architecture (Engine v2, durable wait/resume, multi-tenant fairness, credentials/OAuth2, two-phase credits, 3-layer composites, clean-room licensing) and exact `apiOpenArt` codebase integration facts. **Zero frontend scope.**
> - **For Gemini Neon & Future Coding Agents:** The authoritative Tier-3 mission context grounding Phase 0–4 planning, grilling, ADR drafting (`ADR-0021+`), deep module design, and vertical-slice TDD implementation—strictly scoped to the **V1 transport-agnostic engine (`public/tools.js` ONLY)** while leaving legacy `src/systems/workflow-engine/` untouched.

> [!IMPORTANT]
> ### V1 SCOPE (Active Build Target — Engine Only, Zero Frontend, Tools-First)
> - **Engine Only (Zero Frontend, Transport-Agnostic, User-Quota-Free):** **No frontend or UI planning of any kind.** The engine does **not** care how the backend receives user requests or what per-user limits/quotas exist—it simply takes the work and executes it cleanly, exposing **`public/tools.js` (`#<new-system>/tools`)** as its sole public seam.
> - **Fail-Fast (Zero Engine Retries) & Storage-Agnostic:** When any node fails, the engine stops the run immediately—connection/network retries belong strictly to the node or provider (`#models/tools`), never the engine. The engine cares **only** about executing the run and recording history; where/whether outputs get saved is solely a node's job (via a Save node or destination node in the workflow).
> - **Build Order (Clean From Scratch With Redis + BullMQ From Day 1):** Build the complete 16-file `flow-engine` directly with **Redis + BullMQ** (`flowWorker` + Redis Hash `EXPIRE` live status) + **2 real nodes (`Text` & `LLM`)** + single `public.flow_runs` history table (no throwaway RAM-only queue phase; `npm test` injects in-memory boundary fakes per `Rule R20`). Isolated `FlowStoreService` (`public.flows`) and additional nodes follow afterward without touching the engine core.
> - **Public Tools Interface (V1):** `createFlowEngineSystem`, async fire-and-track `startRun` (returns `{ runId, status: "pending" }` immediately; `allowSystemNodes = false` fail-closed default; deduplicates duplicate `(userId, idempotencyKey)` by returning the existing `{ runId, status }`), `getStatus` (checks Redis `ActiveRunsStore` first, falls back to `RunHistoryService.getRun` after completion/TTL expiry — while `FlowExecutor` still never reads history), `listRuns`, `getRun`, `deleteOldRuns`, plus `startFlowWorker` / `stopFlowWorker` (leaving root `worker.js` untouched until production enablement) **ONLY** on `#flow-engine/tools` (`cancel` is DEFERRED post-V1; keep only a cheap unimplemented `stopRequested` check hook between nodes). <!-- no-check -->
> - **Temporary Run State (Redis + BullMQ From Day 1):** Active live status lives in **Redis** (`ActiveRunsStore` Hash `flow:run:{runId}` with `EXPIRE`/TTL; verify `maxmemory-policy noeviction` + persistence); delivery jobs flow via **BullMQ `flow-runs`** (`attempts: 1`, `removeOnComplete: true`, `maxStalledCount: 0`) pulled by `flowWorker` (`concurrency: 3–6` parallel runs); intermediate `runData` lives strictly in isolated **Worker RAM** (`FlowExecutor` + `NodeExecutionContext`, cleared 100% in `finally`). Worker crash = run **fails** (`maxStalledCount: 0` + simple `StuckRunSweeperService`); **no resume, no checkpointing, no Watchdog reconcile in V1**.
> - **Postgres = History Only (1 Table):** Single `public.flow_runs` table storing run status, cost, compact `final_output` (**capped at `64 KB`** for V1 terminal `Text`/`LLM` `{ text }`; future media flows store compact refs like `mediaId`, never expiring provider URLs), error, timestamps (`created_at`), and per-node status/cost/error in a JSONB column—**`$trigger` inputs, prompts, and intermediate node payloads are NEVER stored**. Accessed exclusively via isolated `src/systems/flow-engine/internal/services/RunHistoryService.js` <!-- no-check --> (`@owns`, Rule R9) exposing 4 clean CRUD ops and a narrow write-only `history` port (`startRun`, `finishNode`, `finishRun`) that `FlowExecutor` never reads and whose write failures never fail a run.
> - **No Workflow Versioning:** Edits overwrite in place (no rollback, no publish step; `workflow_versions` removed). Each run snapshots the flow at start; every node keeps numeric `typeVersion`.
> - **V1 Nodes, Graph Topology & Expressions:** `Text` node (`{ text }`) + `LLM` node (`#models/tools` unified `runModel` port — `executeLLM` & `executeGeneration` permanently removed — → `{ text }`, safety-neutral in V1); acyclic DAG with **at most 1 incoming `main` edge per node** (sequential execution, zero cycles); zero-`eval` expressions locking **`{{ $node["<nodeId>"].json.<field> }}`**, `{{ $json.<field> }}`, `{{ $trigger.<field> }}` resolved by the engine *before* node execution (static rejection of forward node references). Node `description` carries `visibility: "system" | "public"` enforced by the backend at save & run time (`allowSystemNodes = false` default).
> - **Legacy `workflow-engine` Deprecation:** System 6 (`src/systems/workflow-engine/`) is **DEPRECATED and planned to be removed in the future** once existing `generation` consumers migrate to System 7 (`src/systems/flow-engine/`).
> - **Authoritative ADRs & Glossary:** Settled via `/grill-with-docs` — recorded in `docs/adr/0021-flow-engine-isolated-tools-only-system.md`, `docs/adr/0022-flow-engine-v1-ephemeral-state-and-history-only-db.md`, and `docs/agents/GLOSSARY.md` (`Flow Engine`, `Flow`, `Flow Run`, `Run History`, `Text Node`, `System Node`, `Public Node`, `Save Node`).
> - **Explicitly DEFERRED (post-V1 — Preserved Below as Future Backend Reference):** Isolated `FlowStoreService` (`public.flows`, overwrite-on-edit — immediate follow-up), Generation nodes (return `{ url, mimeType }` only) + separate Save node (`mediaId`), `condition`/`merge`/`loop`/`wait`, pipes/`$loop`/`$vars`/`$media`, Engine v2 suspension, durable wait/resume & wait tokens, Watchdog reconcile, Fair Dispatcher, Composites ("big nodes"), Credentials Vault & integrations, Billing/credits (`ADR-0018`), `cancel`, partial execution/`pinData`, and large-blob spill.

---

## DECISIONS LOG (Locked / Proposed / Open)

### A. Confirmed by User (Locked — Do Not Re-Grill)

1. **Temporary Run State (Redis + BullMQ Directly From Day 1; Crash = Fail):** State during a run is temporary — built clean from Day 1 directly on **Redis** (`ActiveRunsStore` Hash `flow:run:{runId}` with `EXPIRE`/TTL) + **BullMQ `flow-runs`** (`flowWorker`, `concurrency: 3–6`, `attempts: 1`, `removeOnComplete: true`, `maxStalledCount: 0`) + isolated **Worker RAM** inside `FlowExecutor` (cleared 100% in `finally`). No throwaway RAM-only queue phase (`npm test` injects in-memory fakes per `Rule R20`). If a worker crashes, the run **fails** (no resume, no checkpointing, no Watchdog reconcile in V1) and `StuckRunSweeperService` marks runs stuck `running` > `30 min` as `failed`.
2. **Postgres Is History Only (1 Table in V1):** Single table `public.flow_runs`: run status, cost, compact `final_output` (**capped at `64 KB`** for V1 terminal `Text`/`LLM` `{ text }` output; future media flows store compact refs like `mediaId`, never expiring provider URLs), error, timestamps (`created_at`), and per-node status/cost/error inside `node_summaries` JSONB. **`$trigger` inputs, prompts, and intermediate node payloads are NEVER stored anywhere in Postgres.** `workflow_node_runs` is removed from V1 (folded into JSONB); the other future tables are marked `DEFERRED (post-V1)`.
3. **No Workflow Versioning:** User edits overwrite in place (no rollback, no publish step; `workflow_versions` removed everywhere). Every run takes a frozen copy (snapshot) of the workflow at start so edits never affect an in-flight run. Keep numeric `typeVersion` on every node (cheap future-proofing). Composite versioning stays deferred with composites.
4. **Pure Engine + Isolated History CRUD Service (`RunHistoryService`) & Write-Only `history` Port:** `src/systems/<new-system>/internal/services/RunHistoryService.js` (`@owns`, Rule R9) is a **standalone, isolated table service** dedicated solely to managing `public.flow_runs` via `internal/db/` (`Rule R12`) with **4 clean operations** (**Add**: `startRun`, **Update**: `finishNode` / `finishRun` / `markStuckFailed`, **Read**: `getRun` / `listRuns`, **Delete**: `deleteRun` / `deleteOldRuns` — never deleting `running` runs). `FlowManagerService` and `StuckRunSweeperService` never touch the repository directly—they call only these clean service tools. `FlowExecutor` receives only the write-only `history` port (`startRun`, `finishNode`, `finishRun`), **never** reads from history to execute, and logs/swallows write failures so they never fail a run. *(Phase 3 adds a matching isolated `FlowStoreService` for `public.flows` with the same 4 clean CRUD operations: add, read, update [overwrite], delete.)* Tests inject an in-memory fake of the port (`Rule R20`).
5. **V1 Public Interface = `startRun` + `getStatus` ONLY (`cancel` DEFERRED):** `cancel` is deferred post-V1 due to open credit semantics (refunding loses money already paid to providers; not refunding is unfair; future rule = charge completed or in-progress nodes, refund the rest). Remove `canceling`/`canceled` states and cancel endpoint from V1. Keep per-node timeout + max total run duration (safety stop, not user cancel) plus a cheap unimplemented `stopRequested` flag check between nodes.
6. **Billing / Credits Out of V1 (`ADR-0018`):** Billing is dormant and NOT part of V1. Node contract may retain optional `estimateCost`, but V1 executes zero reserve, settle, or ledger logic. Section 10 is future design.
7. **Generation Nodes Return `{ url, mimeType }` + Separate Save Node (FUTURE, Post-V1):** Generation nodes never save directly to the media library—they return `{ url, mimeType }` only. A separate **Save node** sends the URL to `#workspace/tools` and returns a permanent `mediaId`. Store `mediaId`, never expiring provider URLs. At workflow-save time, warn if any generation node's output never reaches a Save node. Unsaved intermediate generations never enter the media library.
8. **Node Visibility (`visibility: "system" | "public"`):** Every node `description` declares `visibility: "system" | "public"`. System nodes are usable only by internal workflows/composites. The **BACKEND** must reject any user-saved workflow containing a `"system"` node at **both save time AND run time** (UI hiding is not enough). Composites ("big nodes" built by the team from system/base nodes and published as one public node, base nodes only, no composite-in-composite) stay `DEFERRED (post-V1)`.
9. **First Real Nodes = Text + LLM Only:**
   - **Text node:** param `text` (may contain expressions; usable as system prompt, idea, or any text) → output `{ text }`.
   - **LLM node:** params `model`, `systemPrompt`, `prompt`, `maxTokens`; calls `#models/tools` unified `runModel` via port (`executeLLM` & `executeGeneration` removed) → output `{ text }`.
   - Everything else (generation, Save, integrations, `condition`, `merge`, `loop`, `wait`) is `DEFERRED (post-V1)`. `core.trigger` is optional: run inputs are exposed directly as `$trigger`.
10. **V1 Safe Expressions (Zero-`eval` — Locked n8n-Aligned Syntax):** V1 supports **`{{ $trigger.<field> }}`**, **`{{ $json.<field> }}`**, and **`{{ $node["<nodeId>"].json.<field> }}`** ONLY (`.json` on `$node[...]` prevents future collision with non-JSON `WorkflowItem` fields). The engine resolves all expressions **before** executing a node so nodes receive plain values. Standalone expressions preserve their type; mixed strings interpolate to strings. Missing values fail the node with a clear error message. Static validation rejects references to nodes that execute later. Pipes, `$loop`, `$vars`, `$media` are `DEFERRED (post-V1)`.
11. **Redis + BullMQ From Day 1 (No Throwaway RAM Phase):** Build directly with BullMQ `flow-runs` queue + Redis Hash `EXPIRE` live status (`ActiveRunsStore`) from Day 1; `npm test` injects in-memory boundary fakes per `Rule R20`. Before production rollout, verify Redis config has `maxmemory-policy noeviction` and persistence enabled. Postgres stays history-only.
12. **History Retention:** No automatic deletion in V1, but every run carries `created_at`. Later: periodic cleanup via `RunHistoryService.deleteOldRuns`—must **never** delete runs still `running` or `waiting`.
13. **Order of Work (Greenfield Replacement):** Build the clean 16-file `flow-engine` (pure core + `Text` & `LLM` + isolated `RunHistoryService` + Redis/BullMQ `flowWorker`) from scratch alongside untouched legacy `workflow-engine`; add isolated `FlowStoreService` (`public.flows`) and additional nodes afterward; replace legacy only after parity.
14. **Zero Frontend Scope:** Do **not** include any frontend, UI, canvas, or React Flow planning. All design, schemas, and roadmaps focus exclusively on the backend engine.
15. **Transport-Agnostic Engine (`public/tools.js` ONLY):** The engine does **not** care how the backend receives user requests (HTTP, queues, CLI, or another Business System). The engine owns zero Express routers, zero `public/api.js`, and zero HTTP controllers—it builds itself cleanly on its own terms and exposes **`public/tools.js` (`#<new-system>/tools`)** so external callers talk to it and invoke it cleanly.
16. **Zero Per-User Limits / Quotas Inside the Engine:** The engine does **not** enforce per-user concurrency caps, rate limits, or per-user abuse quotas—it simply takes the work and runs it (worker/process capacity such as `3–6` concurrent runs on one worker is the only concurrency setting; per-user quotas belong strictly to external callers outside the engine).
17. **Zero Engine-Level Retries (Strict Fail-Fast):** The engine performs **zero retries**—if a node fails, the run stops immediately. Network/connection retries (e.g., transient upstream failures) are the sole responsibility of the individual **node** or **provider** (`#models/tools`), keeping every layer strictly in its own job. Safety timeouts (per-node timeout + max total run duration) remain on the engine.
18. **Storage-Agnostic Engine (Saving Is Strictly a Node's Job):** The engine cares **only** about running the workflow and recording run history via `RunHistoryService`. Where or whether any output gets saved (Workspace media, Drive, specific folder, or nowhere) is completely outside the engine's concern—the workflow author simply adds a Save/destination node whenever they want outputs saved.
19. **Canonical System Identity & Glossary (`ADR-0021`):** System directory `src/systems/flow-engine/`, sole public gateway `#flow-engine/tools`, single V1 history table `public.flow_runs`, and glossary terms (`Flow Engine`, `Flow`, `Flow Run`, `Run History`, `Text Node`, `System Node`, `Public Node`, `Save Node`) committed in `docs/agents/GLOSSARY.md`.
20. **Async `startRun`, Fail-Closed `allowSystemNodes`, Neutral Safety & `Rule R21` (`ADR-0021` / `ADR-0022`):** `startRun` returns `{ runId, status: "running" }` immediately (`getStatus` tracks completion); `allowSystemNodes` defaults to `false`; V1 `ai.llm` stays safety-neutral (relying on provider safety; caller or future `System Node` adds extra moderation); `ai.llm` calls `#models/tools` unified `runModel`; `Rule R21` mechanically locks `flow-engine` core purity; engine is 100% provider-agnostic (WaveSpeed check closed).
21. **n8n-Aligned V1 Internal Split (16 Lean Files — Redis + BullMQ Day 1):** Include `NodeExecutionContext` (isolated per-node sandbox inside `internal/core/`), `ActiveRunsStore` (Redis Hash `EXPIRE` inside `internal/services/`), and `flowWorker` (BullMQ `concurrency: 3–6`, `maxStalledCount: 0` inside `internal/workers/`) directly from Day 1, mirroring n8n's `ExecuteContext`, `ActiveExecutions`, and queue worker split.
22. **Idempotency Deduplication, `getStatus` Fallback, Acyclic Topology & Worker Lifecycle Tools:**
    - Duplicate `(userId, idempotencyKey)` on `startRun` returns the existing `{ runId, status }` without starting a duplicate run.
    - `FlowManagerService.getStatus({ userId, runId })` checks Redis `ActiveRunsStore` first and falls back to `RunHistoryService.getRun({ userId, runId })` after completion or TTL expiry (while `FlowExecutor` still never reads history).
    - `flowValidator` accepts any acyclic DAG (chains or fan-out executed sequentially in deterministic topological order) with **at most 1 incoming `main` edge per node** (rejecting cycles and multi-input fan-in until `core.merge` ships).
    - `#flow-engine/tools` exposes `startFlowWorker` and `stopFlowWorker` ready to wire, while root `worker.js` remains untouched during V1 build until production enablement. <!-- no-check -->

### B. Confirmed Defaults (Settled via `/grill-with-docs` — Locked)

- **B1 — Items:** Represent payloads as a list of items internally; V1 nodes read the first item.
- **B2 — Final Output:** Equal to the results of terminal nodes that have no downstream node.
- **B3 — Run Inputs:** Free JSON object exposed directly as `$trigger`.
- **B4 — Error Policy:** Strict fail-fast — any failing node stops the run immediately with **zero engine retries** (network/connection retries belong to nodes/providers per Locked A17).
- **B5 — Execution Topology:** No `condition` or `merge` in V1; nodes execute sequentially, one at a time.
- **B6 — Workflow Input Passing:** Workflow JSON is passed directly into `startRun` in V1 (no `flows` table yet); storage tools arrive in Phase 3 (one table, overwrite on edit).
- **B7 — V1 States:** Run states = `pending`, `running`, `completed`, `failed`; node states add `skipped`.
- **B8 — V1 Safety Limits:** Max run duration `30 min`; max `50` nodes per flow; Text node max `64 KB`; LLM per-node timeout `60 s`; worker/process concurrency `3–6` parallel runs.
- **B9 — Cheap-Now Foundations:** `schemaVersion` in flow JSON, numeric `typeVersion` per node, `userId` metadata on every run (for history scoping, logs & `runModel` — zero engine-enforced user quotas), `idempotencyKey` on `startRun`, uniform result/error shape (`error` carries `transient` vs. `permanent` kind), and `runId` in every structured log line.

### C. Open Items (FRONTIER EMPTY — `/grill-with-docs` Complete!)

- **Zero unresolved V1 design-tree questions remain.** All items from Rounds 1 and 2 are settled and recorded in `docs/agents/GLOSSARY.md`, `docs/adr/0021-flow-engine-isolated-tools-only-system.md`, and `docs/adr/0022-flow-engine-v1-ephemeral-state-and-history-only-db.md`. Ready for Phase 2 deep-module contract confirmation and Phase 3 Parent V1 Spec + Tracer-Bullet GitHub Tickets!

---

## Attribution & Design Provenance Legend

Every architectural mechanism in this document carries an explicit provenance tag so readers, reviewers, and agents can distinguish verified codebase facts from n8n architectural concepts and original clean-room designs:

- **`[Code-Verified Repo Fact]`** — Verified directly against live `apiOpenArt` source files, `scripts/arch-check.cjs`, `supabase/migrations/`, `package.json`, and GitHub repository metadata. Authoritative ground truth.
- **`[Verified n8n Pattern]`** — High-level architectural pattern verified against official n8n documentation (`docs.n8n.io`) and documented n8n package/core architecture. Concepts studied clean-room only; **zero source code copied**.
- **`[Community-Verified n8n Nuance]`** — Real-world operational behavior or known edge case reported in n8n engineering/community analyses (e.g., `maxStalledCount: 0`, Merge dropped-branch silent stop, nested `EngineRequest` pitfalls, monolithic `execution_data` JSON bloat) that we proactively design around.
- **`[apiOpenArt Clean-Room Design]`** — Original architecture engineered specifically for `apiOpenArt`'s multi-tenant AI media SaaS requirements (per-user concurrency/fairness, non-blocking async AI provider waits, two-phase credit ledger integration, 3-layer Base/Composite/User-Workflow model, zero server-side user code execution, AES-256-GCM tenant-bound AAD encryption, and `apiOpenArt` Rules `R1`–`R20`).

---

## Table of Contents

0. [DECISIONS LOG (Locked / Proposed / Open)](#decisions-log-locked--proposed--open)
1. [Section 1: Mission, Strategic Context & The 10 Locked Project Decisions](#section-1-mission-strategic-context--the-10-locked-project-decisions)
2. [Section 2: Current `apiOpenArt` Baseline — Legacy `workflow-engine` Audit & Host System Contracts](#section-2-current-apiopenart-baseline--legacy-workflow-engine-audit--host-system-contracts)
3. [Section 3: Clean-Room Licensing & Build-vs-Buy Rationale](#section-3-clean-room-licensing--build-vs-buy-rationale)
4. [Section 4: Target Modular Architecture & Unidirectional Layering Inside `apiOpenArt`](#section-4-target-modular-architecture--unidirectional-layering-inside-apiopenart)
5. [Section 5: Core Engine Mechanics — Classic `WorkflowExecute` + Engine v2 (Ch 2.1 & 2.6)](#section-5-core-engine-mechanics--classic-workflowexecute--engine-v2-ch-21--26)
6. [Section 6: Foundational Engine Engineering (Units 0.2–0.6 in Full Technical Depth)](#section-6-foundational-engine-engineering-units-0206-in-full-technical-depth)
7. [Section 7: Node Contract, Registry, Versioning & 3-Layer Model (Ch 4.1 + Part 2)](#section-7-node-contract-registry-versioning--3-layer-model-ch-41--part-2)
8. [Section 8: Security, Safe Expressions & Credentials Vault (Ch 3.2 & 4.4)](#section-8-security-safe-expressions--credentials-vault-ch-32--44)
9. [Section 9: PostgreSQL Schema — V1 History-Only Table & Multi-Tenant Isolation (Unit 3)](#section-9-postgresql-schema--v1-history-only-table--multi-tenant-isolation-unit-3)
10. [Section 10: `DEFERRED (post-V1)` — Two-Phase Credits & Financial Safety (`#billing/tools` + `#models/tools`)](#section-10-deferred-post-v1--two-phase-credits--financial-safety-billingtools--modelstools)
11. [Section 11: Canonical Workflow Document v1 JSON & Public Tools Interface (`#<new-system>/tools`)](#section-11-canonical-workflow-document-v1-json--public-tools-interface-new-systemtools)
12. [Section 12: Zero-Disruption Coexistence & `DEFERRED (post-V1)` Strangler Cutover Strategy](#section-12-zero-disruption-coexistence--deferred-post-v1-strangler-cutover-strategy)
13. [Section 13: Phased Implementation Roadmap & Unresolved Design-Tree Open Questions](#section-13-phased-implementation-roadmap--unresolved-design-tree-open-questions)
14. [Section 14: Canonical Glossary, Terminology Disambiguation & Repo Gotchas Cheat Sheet](#section-14-canonical-glossary-terminology-disambiguation--repo-gotchas-cheat-sheet)

---

## Section 1: Mission, Strategic Context & The 10 Locked Project Decisions

### 1.1 Architectural Mission & Modular Monolith Rationale

`apiOpenArt` is evolving from hardcoded, linear single-purpose AI generation pipelines into a full **user-programmable, multi-tenant AI creative & automation workflow platform** where:
1. Engineering builds thin, audited **Base Nodes** wrapping AI generation, LLM reasoning, Workspace media storage, and external SaaS automation (Google Drive, Notion, Google Sheets, Telegram, Email).
2. Internal creators and power users compose Base Nodes into reusable, versioned, monetizable **Composite Nodes / Skills** whose secret internal prompts stay encapsulated.
3. Callers and peer systems assemble Base Nodes and published Composites into declarative **User Workflows** and invoke the engine cleanly through its **`public/tools.js` (`#<new-system>/tools`)** gateway—with the engine completely decoupled from HTTP transport or any frontend.

**Critical Architectural Boundary:** The new engine is built **from scratch as a brand-new, isolated 7th Business System** under `src/systems/<new-system>/`. Legacy System 6 (`src/systems/workflow-engine/`) and its live `/v1/generations` pipeline stay **100% untouched** during design, construction, and early rollout until explicit parity-verified cutover (Section 12).

**Why Modular Monolith Over Flat Monolith or Microservices (`[apiOpenArt Clean-Room Design]`):**
- **Flat Monolith (Rejected):** Tangled code makes every change risky and untestable.
- **Microservices (Rejected for V1–V4):** Network hops, distributed transactions, and fleet ops add massive complexity before scale demands physical splits.
- **Modular Monolith (Our Architecture):** Single deployable repository divided into strict black-box Business Systems with **low coupling** (cross-system access exclusively via `public/tools.js` / `#<system>/tools` contracts—the "restaurant menu", never walking into another system's kitchen or DB tables) and **high cohesion** (each system owns one cohesive domain).
- **Unidirectional Dependency Arrow:** Arrows point strictly downward from the new workflow system toward foundational systems (`models`, `workspace`, `identity`, optional `billing`). Lower-level systems **never** import the workflow system. When a lower-level or peer system needs to react to workflow outcomes (or vice versa), communication flows via **domain events / transactional outbox**—zero circular dependencies.

### 1.2 The 10 Locked Project Decisions (Non-Negotiable Invariants)

These 10 strategic decisions govern every downstream design, ADR, schema, and ticket:

| # | Decision | Concrete Engineering Invariant |
| :--- | :--- | :--- |
| **D1** | **Clean-Room Build (Zero n8n Embedding/Copying)** | Never copy, fork, or embed n8n inside `apiOpenArt`. n8n's Sustainable Use License (SUL) restricts commercial products whose end-user value is building/running workflows without an Embed license. Study public patterns clean-room only; author 100% original ESM JS code. |
| **D2** | **Isolated 7th Business System (Unidirectional Dependencies)** | Build as a self-contained Business System under `src/systems/<new-system>/` alongside untouched `src/systems/workflow-engine/`. Communicate with `#models/tools`, `#workspace/tools`, `#identity/tools`, and optional `#billing/tools` strictly through public gateways (or injected ports at `src/container.js`). Zero upward or cyclic dependencies. |
| **D3** | **3-Layer Node Model** | **Layer 1: Base Nodes** (engineering-authored stateless adapters). **Layer 2: Composite Nodes / Skills** (declarative workflows of Base Nodes published as a single clean node — `DEFERRED`). **Layer 3: User Workflows** (declarative JSON graphs executed by the engine via `#<new-system>/tools`). |
| **D4** | **Strict Ban on Composite-in-Composite** | Layer 2 Composites may contain **Layer 1 Base Nodes ONLY**. Enforced statically at publish time. Guarantees bounded execution depth, deterministic cost summation, simple capability union, and zero recursive explosion. |
| **D5** | **Engine-First, Transport- & UI-Agnostic (`public/tools.js` ONLY)** | *(Updated — Locked A14 / A15)* Zero frontend/canvas scope and zero HTTP request-handling inside the engine. The engine owns its pure execution JSON contract and exposes **`public/tools.js` (`#<new-system>/tools`)** so any backend caller or consumer talks to it through clean DTO tools. |
| **D6** | **Temporary Run State (Redis + BullMQ + Worker RAM) & Postgres History Only** | *(Updated for V1 — Locked A1/A2/A11)* State during a run is **temporary** and built clean on **Redis + BullMQ from Day 1**: Redis Hash (`EXPIRE`/TTL, requiring `maxmemory-policy noeviction` + persistence) for live status, BullMQ `flow-runs` (`maxStalledCount: 0`) for delivery jobs, and isolated Worker RAM inside `FlowExecutor` (cleared in `finally`) for intermediate `runData`. Worker crash = run **fails** (`StuckRunSweeperService`; no checkpointing/resume in V1). **PostgreSQL stores run history only** (single `public.flow_runs` table in V1). |
| **D7** | **1 Singleton Manager, 1 Isolated Executor Per Run** | One **Manager** validates intake, quotas, snapshots, and dispatches work without running nodes itself. Each run spawns a fresh, ephemeral **Executor** instance with strictly isolated state (zero shared mutable globals). |
| **D8** | **Two-Phase Credits with Pinned Pricing (`DEFERRED (post-V1)`)** | *(Amended for V1 — Locked A6)* Billing is dormant per `ADR-0018` and **out of V1 scope**. The node contract may keep an optional `estimateCost` hook delegating to `#models/tools`, but V1 executes **zero** credit reserve, settle, or ledger logic. Full two-phase hold/settle/refund design is preserved in Section 10 as future design. |
| **D9** | **Zero Server-Side User Code Execution & Defense-in-Depth** | End-users never write JS/Python executed on our servers. Safe recursive-descent expression AST only; backend-enforced node `visibility: "system" | "public"`; strict hard quotas on nodes, timeouts, payload sizes, and concurrency (with encrypted credentials & capabilities manifest deferred post-V1). |
| **D10** | **First-Class Automation Base Nodes (`DEFERRED (post-V1)`)** | *(Strategic direction retained; DEFERRED post-V1)* Delivery/productivity integrations (`Google Drive`, `Notion`, `Google Sheets`, `Telegram`, `Email`) will ship post-V1 as standard Layer 1 Base Nodes declaring typed `credentials` slots. |

### 1.3 Explicit Scope Guardrails (V1 vs. Deferred Post-V1)

- **In Scope (V1 — Clean Greenfield Engine With Redis + BullMQ From Day 1, Locked A1–A22):**
  - Brand-new isolated 7th Business System under `src/systems/flow-engine/` (legacy `src/systems/workflow-engine/` and root `worker.js` stay untouched). <!-- no-check -->
  - Pure sequential Engine Core (`Rule R21`: `NodeRegistry` with `typeVersion` & `visibility: "system" | "public"`, acyclic max-1-in-edge `flowValidator`, `structuredClone` start-time snapshot, `NodeExecutionContext`, sequential fail-fast `FlowExecutor` with zero engine retries and cheap unimplemented `stopRequested` hook).
  - Public tools interface V1 on `#flow-engine/tools` ONLY (zero HTTP/Express inside the engine): `createFlowEngineSystem`, async `startRun` (idempotent on `(userId, idempotencyKey)`, `allowSystemNodes = false`), `getStatus` (Redis first, fallback to history), `listRuns`, `getRun`, `deleteOldRuns`, plus `startFlowWorker` / `stopFlowWorker`.
  - **2 Real Base Nodes ONLY:** `Text` node (`core.text` → `{ text }`, 64 KB) and `LLM` node (`ai.llm` → `#models/tools` unified `runModel` port → `{ text }`, 60s timeout, safety-neutral).
  - Zero-`eval` safe expression resolver locking `{{ $trigger.<field> }}`, `{{ $json.<field> }}`, `{{ $node["<nodeId>"].json.<field> }}` resolved *before* node execution (static rejection of forward node refs).
  - Temporary run state directly on **Redis + BullMQ** (`ActiveRunsStore` Hash `EXPIRE` + `flowWorker` `concurrency: 3–6`, `maxStalledCount: 0` + isolated Worker RAM cleared in `finally` + `StuckRunSweeperService`). `npm test` injects in-memory fakes per `Rule R20`.
  - Postgres **history-only** single table (`public.flow_runs`, compact `<= 64 KB` `final_output` only — zero prompts/inputs/intermediates) accessed exclusively via isolated `RunHistoryService` (`@owns`, Rule R9) exposing 4 clean CRUD ops + narrow write-only `history` port (`startRun`, `finishNode`, `finishRun`).
- **Explicitly DEFERRED (post-V1 — Preserved Below as Future Backend Reference):**
  - **Follow-up Step (Flow Storage):** Isolated `FlowStoreService` (`public.flows`, overwrite-on-edit, zero `workflow_versions`) exposing `saveFlow`, `getFlow`, `listFlows`, `deleteFlow` on `#flow-engine/tools`.
  - **Additional Nodes:** Generation nodes (`media.image`, `media.video` returning `{ url, mimeType }` only) + separate Save node (`workspace.save_media` returning `mediaId`) + save-time unsaved-generation warning.
  - **Later Phases:** `condition`/`switch`/`merge`/`loop`/`wait` nodes, pipes/`$loop`/`$vars`/`$media`, Layer 2 Composites ("big nodes", base-only), Credentials Vault & OAuth2/Automation nodes, Billing/credits (`ADR-0018` exit), `cancel` (partial-charge policy), Engine v2 suspension (`EngineRequest`/`EngineResponse`), durable wait/resume & `workflow_wait_tokens`, Watchdog reconcile & write-ahead job intent, `workflow_node_runs` & `workflow_events_outbox`, Fair Dispatcher, partial execution/`pinData`, large-blob spill, and Strangler cutover from legacy `generation`.
- **Permanently Excluded (Out of Engine Scope):**
  - Any frontend, canvas, or UI planning (Locked A14).
  - HTTP request handling, Express routers, controllers, or `public/api.js` inside the engine system — any backend HTTP consumer lives outside the engine and calls `#<new-system>/tools` (Locked A15).
  - Any modification to legacy `src/systems/workflow-engine/**` during V1–Phase 3.
  - Workflow versioning (`workflow_versions` table, publish step, rollback — permanently removed per Locked A3).
  - Arbitrary user-authored JS/Python `Code` nodes or `eval`/`vm`/`vm2` sandboxes (permanently forbidden by D9).
  - Arbitrary `core.http_request` node without the full 8-point SSRF defense (Section 8.6).
  - Composite-in-Composite nesting (permanently forbidden by D4).

---

## Section 2: Current `apiOpenArt` Baseline — Legacy `workflow-engine` Audit & Host System Contracts

All facts in Section 2 are **`[Code-Verified Repo Fact]`** audited directly from `apiOpenArt` source files.

### 2.1 Live Repository Topology, Runtime Processes & Installed Dependencies

`apiOpenArt` currently contains **6 Business Systems** (5 active at runtime, 1 dormant):

| System | Path | Runtime Status | Role |
| :--- | :--- | :--- | :--- |
| **System 1** | `src/systems/generation/` | Active | Unified `/v1/generations` intake, BullMQ `workflow-jobs` queue dispatch & `useCaseWorker` |
| **System 2** | `src/systems/models/` | Active | Stateless provider registry, parameter validation, pricing engine & LLM/Image/Video execution (102 manifests, 5 providers) |
| **System 3** | `src/systems/billing/` | **Dormant (ADR-0018)** | Complete wallet, two-phase credit holds (`public.transactions`), reaper & DLQ—intact in repo/DB, unwired from runtime |
| **System 4** | `src/systems/workspace/` | Active | Standalone-portable data, media & organization system (Rule R19, ADR-0019; 7-module 5-layer DAG) |
| **System 5** | `src/systems/identity/` | Active | Auth (`requireAuth`), rate limiting (`rateLimit`), inverted ownership enforcement (`assertOwns` -> 404) |
| **System 6** | `src/systems/workflow-engine/` | Active (Legacy) | Stateless, queue-free, DB-free V3 DAG runner governed by Rule R18 (`ADR-0005`, `ADR-0006`) |

**Process & Composition Bootstrap:**
- **`index.js` (Process 0 — HTTP API):** Imports `src/container.js`, mounts `/health`, `/ready`, `/v1` (`src/api/v1/routes.js`), and `/v1*` 404/error handlers (`{ error: { type, code, message, param?, details?, retryable, request_id } }`). Default JSON body limit `1mb` (scoped `30mb` routes require `scopedLargeBodyIp` + `requireAuth` before body parsing). CORS allows `GET, POST, PUT, PATCH, DELETE` and headers `Authorization, Content-Type, Idempotency-Key, X-Request-Id`. Waits up to 5s for `waitForRedis` (and `waitForRateLimitRedis` when `RATE_LIMIT_STORE=redis`) before listening.
- **`worker.js` (Process 1 — Background Worker):** Minimal 6-line entrypoint loading `dotenv/config`, `src/container.js`, and `startGenerationWorker()` from `#generation/tools`. The new 7th system's worker can either boot alongside `startGenerationWorker()` in `worker.js` or run as an independent worker process via `#<new-system>/tools`. <!-- no-check -->
- **`src/container.js` (Composition Root):** Enforces fail-safe boot checks (`INTERNAL_SECRET >= 32 chars` in prod; `RATE_LIMIT_STORE=redis` in prod unless `ALLOW_IN_MEMORY_RATE_LIMIT=true`), wires `workspace` via `createWorkspaceSystem(...)`, composes `db`, locks ownership resolvers via `configureOwnershipResolvers(...)`, locks legacy `configureWorkflowAdapters(workflowAdapters)`, and wires `generation`.
- **`package.json` (`type: "module"` — Already Installed Dependencies):** Zero new npm packages are required to build Phases 1–4! Already installed and available:
  - Validation & Docs: `zod@^4.3.6` (re-exported from `#shared`), `ajv@^8.20.0`, `ajv-formats@^3.0.1`, `@scalar/express-api-reference@^0.10.51`
  - Queue & Redis: `bullmq@^5.75.2`, `ioredis@^5.10.1`, `@upstash/redis@^1.37.0`
  - HTTP, Realtime & Rate Limit: `express@^4.18.3`, `cors@^2.8.5`, `cookie-parser@^1.4.7`, `multer@^2.1.1`, `socket.io@^4.8.3`, `rate-limiter-flexible@^11.2.1`, `express-rate-limit@^8.3.0`
  - DB, Media & Utils: `@supabase/supabase-js@^2.97.0`, `sharp@^0.34.5`, `pino@^10.3.1`, `decimal.js@^10.6.0`, `uuid@^9.0.1`, `yaml@^2.8.0`, `node-fetch@^3.3.2`, `dotenv@^16.4.5`
  - AI SDKs: `@fal-ai/client@^1.9.4`, `@google/genai@^2.19.0`, `@higgsfield/client@^0.2.6`, `@huggingface/inference@^4.13.13`, `@runwayml/sdk@^4.29.0`, `openai@^6.25.0`

### 2.2 Legacy `src/systems/workflow-engine/` Forensic Audit (33 Files)

Legacy System 6 is a compact, stateless, in-process, single-attempt DAG runner consisting of 33 files (1 public barrel, 1 adapter registry, 1 error module, 5 core files, 9 node files, 8 skill files, 8 workflow files):
- **Public Gateway (`src/systems/workflow-engine/public/tools.js` — 11 exports):** `verifyInput`, `calculateCost`, `createWorkflowEngine`, `runWorkflow`, `configureWorkflowAdapters`, plus 6 neutral error classes (`WorkflowEngineError`, `WorkflowValidationError`, `WorkflowCompilationError`, `WorkflowUpstreamError`, `WorkflowNotFoundError`, `WorkflowSafetyError`). Has **no** `public/api.js`. <!-- no-check -->
- **Adapters (`src/systems/workflow-engine/internal/adapters.js`):** 10-key composition-root registry (`getCharacterPromptContext`, `getElementPromptContext`, `getMediaById`, `getMediaUrls`, `getAssetPrimaryMedia`, `getWorkflowPrimaryMedia`, `completeMedia`, `persistExternalMedia`, `assertOwns`, `assertOwnsAny`), locked outside `NODE_ENV=test`, failing closed (`500 WORKFLOW_ADAPTER_NOT_CONFIGURED`) before Wave 1. <!-- no-check -->
- **5 Core Files (`src/systems/workflow-engine/internal/core/`):**
  - `NodeRegistry.js`: Enforces `/^(base|custom)\.[a-z0-9_]+$/`, `INPUT_TYPES`/`RETURN_TYPES`, `OUTPUT_NODE`, `CACHEABLE`, `estimateCost`, `planOutputs`, `freeze()`.
  - `GraphCompiler.js`: Backward-prunes from `OUTPUT_NODE === true` (silently drops unreachable nodes; fails if no output node), strictly rejects all cycles via DFS (`WorkflowCompilationError`), builds static Kahn topological waves (`waves: string[][]`), caches compiled plans in a `WeakMap` for frozen defs. **Known blind spot:** Only validates top-level `{ fromNode, output }` bindings during compile, whereas `WorkflowExecutor` resolves nested plain-object bindings at runtime. <!-- no-check -->
  - `WorkflowExecutor.js`: Executes wave-by-wave via `await Promise.all(wave.map(...))` (strict barrier per wave; first rejection aborts whole wave). Hardcoded `attempt: 1` (zero automatic retries). Uses in-memory per-run SHA-256 `Map` cache disposed in `finally`. No expression language, no `Item[]` array flow, no branching or error ports. <!-- no-check -->
  - `ExecutionEngine.js`: Orchestrates `verifyInput`, `calculateCost`, `runWorkflow`, `onSuccess`/`onFailure` hooks, and `ErrorSystem.process` + `sanitizePublicError`. **Known domain leakage:** `verifyInput()` directly inspects `base.image_generate`/`base.video_generate` and imports `inspectModelMetadata()` from `src/systems/workflow-engine/internal/nodes/base/imageGenerateNode.js`. <!-- no-check -->
  - `JobExecutionContext.js`: Frozen run identity + mutable execution state + per-run `Map` cache. <!-- no-check -->
- **7 Base Nodes + Helper:** `base.resolve_references` (825 LOC), `base.llm`, `base.extract`, `base.text_template`, `base.image_generate`, `base.video_generate`, `base.save_media` (`OUTPUT_NODE: true`), plus `mediaNodeHelpers.js`. <!-- no-check -->
- **7 Markdown LLM Skills:** `system-safety` (fail-closed safety guard), `translate`, `image-generation`, `image-edit`, `video-generation`, `character-sheet`, `json-output` loaded synchronously via `fs.readFileSync` + `yaml`.
- **7 Hardcoded V3 Workflows (+ 7 Inline Blueprints):** `image-generation-v3`, `image-edit-v3`, `image-angles-v3`, `image-relight-v3`, `image-remove-background-v3`, `video-generation-v3`, `character-sheet-v3`—plus 7 additional inline blueprints (`image-upscale-v3`, `video-upscale-v3`, `motion-control-v3`, `image-layers-v3`, `ads-studio-v3`, `cinema-studio-v3`, `video-edit-v3`) defined inside `src/systems/generation/internal/services/GenerationV1Service.js`. <!-- no-check -->

### 2.3 Legacy `workflow-engine` vs. Target Engine Gap Matrix

| Capability | Legacy `src/systems/workflow-engine/` (`[Code-Verified Repo Fact]`) | Target 7th Business System (`[apiOpenArt Clean-Room Design]`) |
| :--- | :--- | :--- |
| **Workflow Storage & Versioning** | Hardcoded frozen JS modules + inline objects in `GenerationV1Service.js` | Postgres-persisted user workflows, immutable versions, draft/published states, frozen run snapshots | <!-- no-check -->
| **Execution Scheduling** | Static Kahn topological waves (`Promise.all` barrier per wave, RAM-only) | Dynamic `nodeExecutionStack` + `waitingExecution` + dead-branch `SKIPPED` propagation + Engine v2 suspension |
| **Data Model & Lineage** | Flat `{ [port]: value }` objects | Multi-item `WorkflowItem[]` (`json` + `#workspace/tools` `mediaRefs` + `pairedItem` lineage) |
| **Expressions & Mapping** | Static `{ fromNode, output }` / `{ fromInput }` only | Zero-`eval` recursive-descent safe AST (`{{ $json.* }}`, `$node["id"]`, `$trigger`, `$loop`, allowlisted pipes) |
| **Control Flow & Loops** | Strict acyclic DAG; zero conditions, merges, or loops | `core.condition`, `core.switch`, `core.merge` (`waitAllActive`), bounded `core.loop` & Critic-Retry back-edges, `core.wait` |
| **Composites / Skills** | Static `V3_CUSTOM_NODES = []`; markdown LLM skills only | Layer 2 versioned Composites (strict Base-Only 7-gate validator, secret-prompt encapsulation, margin pricing) |
| **Durability & Crash Recovery** | Zero DB persistence; worker crash destroys run | Postgres `workflow_runs` + `workflow_node_runs` checkpoints, write-ahead job intent, `maxStalledCount: 0` + Watchdog reconciliation |
| **Retries & Error Handling** | Hardcoded `attempt: 1` fail-fast | 6-class error taxonomy, AWS full-jitter backoff, per-node `onError` (`stopWorkflow` / `continueRegularOutput` / `continueErrorOutput`) |
| **Async / Long-Running Waits** | Blocks BullMQ worker slot up to 10 min | First-class Engine v2 `WAIT_TIMER` / `WAIT_EXTERNAL` releasing worker slot + webhook/poller CAS resume |
| **Credentials & Integrations** | None (platform env vars inside `models` only) | AES-256-GCM + HKDF + tenant-bound AAD vault, key rotation, OAuth2 PKCE + Redis distributed refresh lock, Secret Scrubber |
| **Multi-Tenant Concurrency** | Per-worker BullMQ concurrency only (`concurrency: 6`) | Tier-1 per-user active/waiting cap (`pg_advisory_xact_lock`) + Tier-2 weighted round-robin Fair Dispatcher |
| **Public Interface & Replayability** | Fixed 11-export `#workflow-engine/tools` | Transport-agnostic `#<new-system>/tools` (`startRun` + `getStatus` in V1; storage/catalog/partial-run tools later) |

### 2.4 Exact Host System Public Contracts (Unidirectional Outbound Dependencies)

#### A. System 1: `generation` (4-File Coupling Seam)
Only **4 files** in the entire codebase import `#workflow-engine/tools`:
1. `src/container.js` — wires frozen 9-key `workflowAdapters` via `configureWorkflowAdapters(...)`.
2. `src/systems/generation/internal/services/GenerationV1Service.js` — calls `verifyInput` during Phase 1 dry-run intake (`createGeneration`), creates `processing` media placeholders via `#workspace/tools`, inserts `public.generations` (`status: 'queued'`), dispatches, and compensates on error. <!-- no-check -->
3. `src/systems/generation/internal/services/WorkflowDispatchService.js` — owns BullMQ queue `workflow-jobs` (`attempts: 1`, `jobId: "usecase-${generationId}"`), validates via `verifyInput`, enqueues full job payload. <!-- no-check -->
4. `src/systems/generation/internal/workers/useCaseWorker.js` — BullMQ `Worker("workflow-jobs", ..., { concurrency: 6 [1..20], lockDuration: 300_000, lockRenewTime: 60_000, stalledInterval: 60_000, maxStalledCount: 0 })`; spawns fresh `ExecutionEngine`, marks `generations` `processing -> succeeded/failed`, fails only `serverContext.mediaIds` on crash. `src/systems/generation/internal/workers/worker.js` also runs `sweepStalePlaceholders()` (30-min stale threshold) every 5 minutes. <!-- no-check -->

#### B. System 2: `models` — Real Providers & The Async Provider Gap (CRITICAL RECONCILIATION)
- **Public Gateway (`#models/tools` — 7 functions + 5 error classes; `executeLLM` & `executeGeneration` REMOVED):**
  - `getCatalog(filters?)`, `getModelConfig(modelIdOrOptions?)`, `getModelSchema(modelOrFamily)`, `validateModelInputs(modelId, params, opts)`, `calculateCost(modelFamily, cleanInput, opts)` → `{ credits, modelId, configVersion }`, unified **`runModel({ modelId, prompt, systemPrompt, params, maxTokens, images, jsonMode, references, userId, timeoutMs, abortSignal, ...opts })`**, `reloadRegistry()`.
- **Internal Resilience (`src/systems/models/internal/execution/modelRunner.js`, `src/systems/models/internal/execution/runtimeExecutor.js`):** Route-level circuit breaker, in-memory `idempotencyKey` promise dedupe, bounded jittered retry + `Retry-After`, `abortSignal`, `timeoutMs`, and BYOK credential hook.
- **Code-Verified Provider Inventory (102 Manifests Across 5 Real Providers — ZERO WaveSpeed):**

| Provider | SDK / Transport | Current Execution Behavior | Decoupled Submit/Poll/Webhook Today? |
| :--- | :--- | :--- | :--- |
| **`fal`** (`queue.fal.run`) | `@fal-ai/client` | **Blocking** `client.subscribe(..., { pollInterval })` (300s timeout) | **None exposed in `#models/tools`.** *(Underlying SDK supports `client.queue.submit(..., { webhookUrl })`, `status`, `result`.)* |
| **`higgsfield`** (`api.higgsfield.ai`) | `@higgsfield/client/v2` | **Blocking** `client.subscribe(..., { withPolling: true })` (600s timeout) | **None exposed in `#models/tools`.** |
| **`runway`** (`api.dev.runwayml.com`) | `@runwayml/sdk` | **Blocking** `resource.create()` → `waitForTaskOutput({ timeout: 600_000 })` | **None exposed in `#models/tools`.** *(Internal `createdTask.id` & `client.tasks.retrieve(id)` exist.)* |
| **`ltx`** (`api.ltx.io`) | `node-fetch` | **Blocking** `POST` → `202 { id }` → in-process `pollJob()` (5s/600s) | **None exposed in `#models/tools`.** *(Bindings already define `endpoint` + `statusEndpoint`.)* |
| **`google`** (`generativelanguage.googleapis.com`) | `@google/genai` | **Blocking** synchronous SDK call or chunk streaming (45s timeout) | **Synchronous / streaming only.** |
| **`generic`** | `node-fetch` | **Blocking** `POST` + optional in-process `_pollTask` | **None exposed in `#models/tools`.** |
| **WaveSpeed** | *Deleted / absent from runtime* | *No `wavespeed/` dir in `src/systems/models/internal/runtime/`; `tests/systems/models/manifestRegistryInvariants.test.js` explicitly asserts deleted WaveSpeed models (`wavespeed_upscale`) stay absent.* | **Absent from runtime.** Only brand-leak/sanitization regexes (`sanitizeError.js`, `modelsController.js`, `jsonSchemaMapper.js`) and stale docs mention it — see Open Item C3. |

> **CRITICAL ARCHITECTURAL GAP (`Async Provider Gap`):** `#models/tools` currently exposes **zero** non-blocking `submitGenerationJob` / `getGenerationJobStatus` / webhook primitives—all 5 active providers block in-process until finished. Section 6.4 defines the exact **Two-Stage Async Path** so Phases 1–3 work immediately against existing `#models/tools`, while Phase 4 adds non-blocking provider primitives to `#models/tools` to unlock worker-free `WAIT_EXTERNAL` suspension and crash-safe `reconcile()`.

#### C. System 3: `billing` — Dormant Two-Phase Credit Ledger (ADR-0018)
- **Runtime Status:** Intact in repository and Postgres, completely unwired from `src/container.js`, `src/api/v1/routes.js`, `worker.js`, and active `npm test` (tested via `npm run test:billing`). <!-- no-check -->
- **Verified `#billing/tools` Exports (14 functions + 7 error classes):**
  - `getCreditBalance({ userId }, ctx)` → `{ userId, balance }`
  - `reserveCredits({ userId, amount, referenceId, metadata }, ctx)` → `{ kind: "NO_CHARGE" | "CHARGEABLE", status: "ACTIVE" | "HELD", referenceId, amount, walletId?, transaction? }` (default TTL 600s; `amount === 0` writes to `public.usage_events`; `amount > 0` atomically debits `public.wallets.balance` and inserts a `PENDING` `DEBIT` row in `public.transactions` via `hold_credits_for_user` RPC)
  - `settleCredits(inputOrRef, ctx)` → `{ settled: true, referenceId, status }` (idempotent `commit_transaction` RPC: `PENDING → COMPLETED`)
  - `rollbackCredits(inputOrRef, ctx)` → `{ rolledBack: true, referenceId, status }` (idempotent `rollback_transaction` RPC: refunds `public.wallets.balance`, `PENDING → FAILED`)
  - `extendHold(holdIdOrObj, ttlSeconds = 300, ctx)` (heartbeat TTL extension, max `+3600s` per call via `extend_hold` RPC)
  - `addCredits`, `listTransactions`, `runReservationReaper` (`expire_stale_holds` RPC with `FOR UPDATE SKIP LOCKED` + quarantine after 3 failed sweeps), `createWalletService`, `createFailedOpsService`, `configureBilling`, `listCreditPackages`, `startWalletWorker`, `stopWalletWorker`.
- **Actual Live Billing Tables (in `public` schema):**
  - `public.wallets` (`id`, `user_id UNIQUE`, `balance numeric(15,2) CHECK >= 0`, `updated_at`)
  - `public.transactions` (`id`, `wallet_id`, `amount numeric(15,2)`, `type transaction_type`, `status transaction_status`, `reference_id varchar(255) UNIQUE`, `metadata jsonb`, `expires_at timestamptz`, `created_at`, `updated_at`) — serves as **both** the active hold table (`type = 'DEBIT'`, `status = 'PENDING'`) and the credit ledger!
  - `public.usage_events`, `public.credit_packages`, `public.failed_wallet_operations`.
- **Verified Partial Settlement Gap:** `settleCredits` currently commits the exact held `amount` on the `PENDING` row in `public.transactions`. Settling a variable `actualAmount <= reservedAmount` (refunding the unused upper-bound margin atomically) will require an additive partial-settlement RPC/tool on `#billing/tools` when Billing exits ADR-0018 dormancy (detailed in Section 10).

#### D. System 4: `workspace` — Standalone Data, Media & Storage (ADR-0019 / Rule R19)
- **Public Gateway (`#workspace/tools` — 65 functions):** `createWorkspaceSystem({ auth, runModel, storageService, db, configureSingletons })`, projects (`ensureDefaultProject`, `resolveProjectId`, `assertProjectAccess`), media (`getMediaById`, `getMediaUrls`, `createPendingMedia`, `completeMedia`, `persistExternalMedia`, `markMediaFailed`, `resolveMediaMetadata`, `getStorageService`), assets (`createAsset`, `getAssetById`, `getAssetPrimaryMedia`, `createAssetPlaceholderAtomic`, `appendMediaToAsset`, `createMediaInAsset`, `setAssetPrimaryMedia`), characters (`getCharacterPromptContext`), elements (`getElementPromptContext`), folders & trash.
- **Storage Invariants (`StorageService` / `StoragePathResolver`):** Default bucket `"generated_images"`; path `<cleanUserId>/<allowedFolder>/<filename>`; strict folder allowlist (`uploads`, `video_uploads`, `audio_uploads`, `audio_outputs`, `thumbnails`, `exports`, `element-references`, `element-sheets`, `character-sheets`, `character-details`, `avatars`, `video-references`); magic-byte MIME filter rejects executables, HTML/script, SVG/XML, and ZIP. *(Implication: spilling large `> 64 KB` JSON workflow payloads cannot reuse `"generated_images"` without either a dedicated storage bucket/table or extending the storage folder/MIME policy—tracked in Section 13.2!)*
- **Rule R19 Guarantee:** `src/systems/workspace/**` is strictly forbidden from importing any peer system, guaranteeing the dependency arrow can ONLY ever point `new-workflow-system → #workspace/tools`.

#### E. System 5: `identity` — Auth, Ownership & Rate Limiting
- **Public Gateway (`#identity/tools`):** `requireAuth`, `rateLimit`, `walletRateLimit`, `assertOwns`, `assertOwnsAny`, `toMediaIdList`, `configureOwnershipResolvers`, `configureIdentityHooks`, `getAuthUserById`, and 5 `Identity*Error` classes.
- **Invariants (`src/systems/identity/internal/middleware/auth.js`, `src/systems/identity/internal/services/OwnershipService.js`):**
  - Rejects `?api_key=` (`401 api_key_in_query_forbidden`); strict `Authorization: Bearer <jwt>` precedence over cookies; binds `userId` to Pino AsyncLocalStorage context.
  - `assertOwns` **always returns HTTP `404`** (never `403`) on missing or foreign-owned resources to prevent ID enumeration.
  - New rate limit policies (e.g., `workflowCrud`, `workflowExecute`, `workflowWebhook`) are registered centrally in `src/shared/config/rateLimitPolicies.js`.

#### F. Shared Technical Kernel (`#shared`, `#shared/redis`, `#shared/db/supabase.js`)
- **`#shared` (`src/shared/index.js`):** Zero Redis, zero DB, zero Express. Exports `z` (Zod v4), `validateSchema`, `AppError` hierarchy + `ErrorSystem` + `sanitizePublicError` + `scrubSensitiveText` + `toV1ErrorResponse`, `createLogger` + AsyncLocalStorage (`runWithContext`, `setContext`, `getContext`, `requestLogger`, `wrapWorkerJob`), `envConfig`, `RATE_LIMIT_POLICIES`, and pure utils (`getValueByPath`, `renderTextTemplate`, `encodeCursor`/`decodeCursor`/`parsePaginationParams`, `inferMediaType`, `calculateAspectRatio`, `concurrency`).
- **`#shared/redis` (`src/shared/redis/index.js`):** Lazy `ioredis` clients (`redisConnection`, `workerRedisConnection`, `rateLimitRedisConnection`, `waitForRedis`, `waitForRateLimitRedis`) + 24h `idempotencyStore` (`createIdempotencyStore`, `computeRequestFingerprint`, `IDEMPOTENCY_KEY_REGEX`).
- **`#shared/db/supabase.js`:** Exports `supabase` and `supabaseAdmin` (`persistSession: false`); strictly restricted by Rule R12 to `internal/(<module>/)?db/**`.

---

## Section 3: Clean-Room Licensing & Build-vs-Buy Rationale

### 3.1 License & Architectural Fit Evaluation

| Platform / Library | License | Permitted Use | Blocked / Risky Use for `apiOpenArt` | Engineering Verdict |
| :--- | :--- | :--- | :--- | :--- |
| **n8n** | **Sustainable Use License (SUL)** *(fair-code)* | Internal company automation, personal use, agency services, hidden backend automations never exposed to external end-users. | **Blocked without commercial Embed license:** Allowing paying SaaS users to build, edit, or run workflows as a core commercial product capability via UI, API, or agent. | **Do NOT embed, fork, or copy code.** Study public architectural patterns clean-room only (`[Verified n8n Pattern]`). |
| **Activepieces** | MIT (Core) + Commercial (`packages/ee`) | Core MIT pieces/engine. | Multi-tenant embedding features sit in commercial `packages/ee`; massive monorepo impedance mismatch with `apiOpenArt`'s Modular Monolith & existing `#models`/`#workspace`/`#billing`. | **Skip.** Integrating/maintaining it costs more than a lean 6k–10k LOC purpose-built engine. |
| **Node-RED** | Apache 2.0 | Permissive commercial embedding. | IoT event-driven runtime built around arbitrary JS `Function` nodes; conflicts with D9 (zero user code), two-phase credits, and durable async AI waits. | **Skip.** Wrong security and execution model. |
| **ComfyUI** | **GPL-3.0** | Open-source GPL derivatives. | **Strong Copyleft:** Copying code obligates GPLv3 source disclosure of `apiOpenArt`. | **Zero code copying.** Graph concept inspiration only. |
| **Temporal / Inngest** | MIT / Apache-2.0 (self-hosted Temporal) / BSL (Inngest server) | Production durable execution infrastructure. | Heavy operational footprint (dedicated cluster/history store) unnecessary when `apiOpenArt` already operates **PostgreSQL 17.6 + Redis + BullMQ**. | **Defer.** Start on Postgres + BullMQ; our pure Engine v2 state machine can port onto Temporal later if hyper-scale demands it. |

*(Legal note: Summary reflects public license documentation as of 2026 and is engineering guidance, not legal advice; confirm any third-party commercial license question with qualified counsel.)*

### 3.2 Strict Clean-Room Engineering Protocol

1. **Permitted:** Studying public documentation, computer-science papers, and high-level architectural mechanisms (source-indexed adjacency graphs, `nodeExecutionStack` / `waitingExecution` execution loops, `EngineRequest`/`EngineResponse` suspension protocols, AES-256-GCM envelope encryption, BullMQ ID-only job queues).
2. **Strictly Forbidden:** Copying, pasting, translating line-by-line, or importing any source file, TypeScript declaration, node implementation, icon asset, or expression runtime from `n8n-io/n8n` or `ComfyUI`.
3. **Original Authoring:** Every file inside `src/systems/<new-system>/` is authored from scratch in clean ESM JavaScript adhering strictly to `apiOpenArt` Rules `R1`–`R20`, Zod v4, Pino logging, `AppError`, and boundary TDD (`Rule R20`).

---

## Section 4: Target Modular Architecture & Unidirectional Layering Inside `apiOpenArt`

### 4.1 Mirroring n8n's Unidirectional Layering Inside One Isolated Business System

In n8n (`[Verified n8n Pattern]`), strict unidirectional package layering ensures the graph kernel never knows about the engine, the engine never knows about Postgres/HTTP, and the UI only consumes pure JSON contracts:

```text
n8n Monorepo Layering              apiOpenArt System 7: src/systems/flow-engine/ (16 Lean Files — Redis + BullMQ Day 1, Tools-Only, Zero HTTP/UI)
─────────────────────              ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
packages/workflow          ──▶     Layer 1: internal/schema/   [PURE — ZERO STORAGE, Rule R21]
                                            ├── flowSchema.js           (Zod Flow & Node description schemas)
                                            ├── flowValidator.js        (acyclic max-1-in-edge DAG, maxNodes, allowSystemNodes=false, forward-ref ban)
                                            └── expressionResolver.js   (zero-eval $trigger / $json / $node["id"].json.<field> pre-execute resolver)
        ↑                                          ↑
packages/core              ──▶     Layer 2: internal/core/     [WORKER RAM ONLY — ISOLATED PER RUN, Rule R21]
                                            ├── NodeRegistry.js         (name@version registry + boot Zod validation)
                                            ├── NodeExecutionContext.js (n8n ExecuteContext-style sealed per-node sandbox)
                                            └── FlowExecutor.js         (fresh isolated instance/run; sequential, fail-fast, 0 retries)
                                            internal/crypto/            ([DEFERRED post-V1] AES-256-GCM AAD Cipher, Secret Scrubber)
        ↑                                          ↑
packages/nodes-base        ──▶     Layer 3: internal/nodes/    [STATELESS — ZERO STORAGE, Rule R21]
                                            ├── index.js                (default V1 registry loader + freeze)
                                            ├── textNode.js             (core.text -> { text }, max 64 KB)
                                            └── llmNode.js              (ai.llm -> #models/tools runModel port -> { text }, 60s timeout)
                                            internal/composites/        ([DEFERRED post-V1] 7-gate validator, sub-run expander)
        ↑                                          ↑
packages/cli (engine side) ──▶     Layer 4: internal/services/ [RUNTIME SHELL — REDIS + BULLMQ DAY 1, Rule R9 @owns]
                                            ├── ActiveRunsStore.js      (n8n ActiveExecutions: Redis Hash flow:run:{id} with EXPIRE TTL)
                                            ├── FlowManagerService.js   (n8n WorkflowRunner: idempotency dedupe, BullMQ enqueue, getStatus Redis→History fallback; zero direct DB)
                                            ├── RunHistoryService.js    (ISOLATED table service for public.flow_runs ONLY: Add / Update / Read / Delete + write-only engine port)
                                            ├── FlowStoreService.js     ([Follow-up] ISOLATED table service for public.flows ONLY: Add / Read / Update [overwrite] / Delete)
                                            └── StuckRunSweeperService.js (calls RunHistoryService update tool for runs stuck > 30 min)
                                            internal/workers/           [V1 ACTIVE — BULLMQ / REDIS]
                                            └── flowWorker.js           (BullMQ flow-runs worker, concurrency 3-6, attempts: 1, maxStalledCount: 0)
                                            internal/db/                [POSTGRES ONLY — Rule R12]
                                            ├── flowRunRepository.js    (sole Supabase importer for public.flow_runs; called ONLY by RunHistoryService)
                                            └── flowRepository.js       ([Follow-up] sole Supabase importer for public.flows; called ONLY by FlowStoreService)
                                            internal/errors.js          (typed error hierarchy with transient / permanent kind)
                                            public/tools.js             [SOLE PUBLIC SEAM — Rule R10/R15/R20; ZERO Express / ZERO api.js]
```

```mermaid
flowchart TB
  subgraph Callers["External Backend Callers (Outside Engine — HTTP, Workers, Peer Systems)"]
    EXT["Any Backend Consumer — calls #flow-engine/tools only; engine is transport-agnostic"]
  end

  subgraph Public["Sole Public System Seam (Rule R10 / R15 / R20 — Zero Storage)"]
    TOOLS["public/tools.js — V1: createFlowEngineSystem, startRun, getStatus, listRuns, getRun, deleteOldRuns, startFlowWorker, stopFlowWorker"]
  end

  subgraph L4["Layer 4: Runtime / Manager Shell (Redis + BullMQ Day 1; ZERO Express / ZERO HTTP)"]
    SVC["internal/services/ — ActiveRunsStore (Redis EXPIRE), FlowManagerService, StuckRunSweeperService (@owns R9) — zero direct DB"]
    HIST["RunHistoryService — Isolated public.flow_runs CRUD (Add / Update / Read / Delete) + write-only engine port"]
    WRK["internal/workers/ — V1: flowWorker (BullMQ concurrency 3-6, maxStalledCount: 0)"]
    DB["internal/db/ — flowRunRepository (Sole Supabase Owner of public.flow_runs, called ONLY by RunHistoryService, Rule R12)"]
  end

  subgraph L3["Layer 3: Stateless Nodes (Zero Storage, Rule R21)"]
    NODES["internal/nodes/ — V1: textNode (core.text), llmNode (ai.llm) — DEFERRED: media, save, control, integration"]
    COMP["internal/composites/ — DEFERRED (post-V1): Publish Validator, Interface Mapper, Sub-Run Expander"]
  end

  subgraph L2["Layer 2: Pure Engine Core (Worker RAM Only — ZERO DB / Redis / Express, Rule R21)"]
    CORE["internal/core/ — NodeRegistry, NodeExecutionContext (per-node sandbox), FlowExecutor (sequential, fail-fast, 0 retries)"]
    CRYPTO["internal/crypto/ — DEFERRED (post-V1): AES-256-GCM + HKDF + AAD Cipher, Secret Scrubber"]
  end

  subgraph L1["Layer 1: Pure Schema & Expression Kernel (Zero Storage / Zero I/O, Rule R21)"]
    SCHEMA["internal/schema/ — flowSchema (Zod v4), flowValidator, expressionResolver (zero-eval)"]
  end

  subgraph Host["Unidirectional Outbound Host Ports (Injected at src/container.js)"]
    M["#models/tools — V1: unified runModel (executeLLM & executeGeneration removed)"]
    W["#workspace/tools — Future: Save Node media persistence (node concern, not engine)"]
    B["#billing/tools — DEFERRED (post-V1, ADR-0018)"]
  end

  EXT --> TOOLS
  TOOLS --> SVC
  TOOLS --> WRK
  WRK --> SVC
  SVC --> HIST
  HIST --> DB
  SVC --> CORE
  SVC --> COMP
  SVC --> CRYPTO
  SVC --> Host
  CORE --> NODES
  CORE --> SCHEMA
  NODES --> SCHEMA
  COMP --> SCHEMA
```

### 4.2 Strict Storage Ownership & Internal Dependency Rules (`Rule R21` + `RunHistoryService`)

| Folder Inside `src/systems/flow-engine/` | Storage Touched | Mechanical Guard | Exact Responsibility |
| :--- | :--- | :--- | :--- |
| **`public/tools.js`** | **None (Zero Storage)** | `Rule R10` / `R15` | Sole public DTO gateway (`#flow-engine/tools`) forwarding calls to `FlowManagerService`, `RunHistoryService` read/cleanup face, and `flowWorker` lifecycle (`startFlowWorker`/`stopFlowWorker`). Zero Express/HTTP. |
| **`internal/schema/`** | **None (Pure 100%)** | `Rule R21` | Pure Zod validation, acyclic max-1-in-edge DAG ordering, `allowSystemNodes = false` enforcement, forward-ref ban, and zero-`eval` `{{ $node["id"].json.<field> }}` expression evaluation. |
| **`internal/core/`** | **Worker RAM Only (Per-Run Isolated)** | `Rule R21` | Holds frozen `snapshot` and intermediate node outputs (`runData`) strictly inside one ephemeral `FlowExecutor` instance, cleared 100% in `finally`. Creates an isolated `NodeExecutionContext` per node so nodes never see engine internals, DB, or Redis. |
| **`internal/nodes/`** | **None (`Stateless`)** | `Rule R21` | Receives plain resolved params + scoped `NodeExecutionContext` (`ports`, `AbortSignal`), returns output. Never stores mutable state across calls; engine stays agnostic to what nodes do internally. |
| **`internal/services/`** | **Manager RAM (ephemeral ms) + Redis Hash (`EXPIRE`)** | `Rule R9` (`@owns`) | `FlowManagerService` validates, deduplicates `idempotencyKey`, snapshots, enqueues to BullMQ, frees Manager RAM, routes `getStatus` (Redis first → `RunHistoryService.getRun` fallback), and **never touches `internal/db/` directly**—calling only the 4 clean tools on **`RunHistoryService`** (and later `FlowStoreService`). **`RunHistoryService`** is a dedicated, isolated CRUD service exclusively for `public.flow_runs` (**Add**: `startRun`, **Update**: `finishNode`/`finishRun`/`markStuckFailed`, **Read**: `getRun`/`listRuns`, **Delete**: `deleteRun`/`deleteOldRuns`). `StuckRunSweeperService` calls `RunHistoryService` to fail stuck runs > 30 min. |
| **`internal/workers/`** *(V1 Active)* | **Redis BullMQ + Worker RAM** | `Rule R9` | `flowWorker` pulls BullMQ `flow-runs` delivery jobs (`concurrency: 3–6`, `attempts: 1`, `maxStalledCount: 0`, `removeOnComplete: true`), updates `ActiveRunsStore` to `running`, and instantiates an isolated `new FlowExecutor(...)` per job. |
| **`internal/db/`** | **Postgres ONLY (`public.flow_runs`)** | `Rule R5` / `R12` | `flowRunRepository` is the **only** file permitted to import `#shared/db/supabase.js` for `public.flow_runs`, called **exclusively by `RunHistoryService`** (never by `FlowManagerService` or `FlowExecutor`). *(Follow-up adds `flowRepository` called exclusively by `FlowStoreService`.)* |

1. **`internal/schema/**` (Layer 1):** Imports **only** `#shared` (Zod v4 `z`, pure utils) and sibling `internal/schema/**`. Zero I/O, zero `fs`, zero `http`, zero DB, zero Redis.
2. **`internal/core/**` & `internal/crypto/**` (Layer 2):** Imports **only** `../schema/**`, `src/systems/flow-engine/internal/errors.js` <!-- no-check -->, `#shared`, and `node:crypto` (in `crypto/`). **Never** imports `internal/db/**`, `internal/workers/**`, `#shared/redis`, Express, or any peer system (`Rule R21`). External capabilities enter strictly via `NodeExecutionContext` **Ports** (`models`, write-only `history`) and **Lifecycle Hooks**.
3. **Isolated Table Service (`RunHistoryService`) & Write-Only `history` Port (Locked A4):**
   - `RunHistoryService` (`@owns`, Rule R9) is a **standalone, isolated service** solely responsible for CRUD on `public.flow_runs` via `flowRunRepository` (Rule R12): **Add** (`startRun`), **Update** (`finishNode`, `finishRun`, `markStuckFailed`), **Read** (`getRun`, `listRuns`), and **Delete** (`deleteRun`, `deleteOldRuns` — never deleting `running` runs).
   - **Zero Direct DB Access in Management:** `FlowManagerService` and `StuckRunSweeperService` NEVER import `flowRunRepository`—they only call `RunHistoryService`'s 4 clean operations. *(Phase 3 follows the exact same isolation with a separate `FlowStoreService` owning CRUD on `public.flows`.)*
   - **Engine-facing write-only `history` port:** `RunHistoryService` exposes ONLY `startRun(record)`, `finishNode(record)`, `finishRun(record)` to `FlowExecutor`. The engine **never** reads from history to execute, and any history write failure is logged with `runId` and swallowed—never failing the run.
   - **Boundary Testing (`Rule R20`):** Public-seam tests inject in-memory fakes of the `models` and `history` ports without touching Postgres.
4. **Zero HTTP / Transport Layer Inside the Engine (Locked A15):** Zero `public/api.js`, zero `internal/controllers/`, and zero `express`/`req`/`res` imports anywhere inside `src/systems/flow-engine/**` (`Rule R13` + `Rule R21`). External backend callers consume **`#flow-engine/tools`** only.

### 4.3 `apiOpenArt` Rules `R1`–`R20` & `npm run gate` Compliance Matrix (`[Code-Verified Repo Fact]`)

Adding a 7th Business System under `src/systems/<new-system>/` is **natively supported** by `scripts/arch-check.cjs` (`R10`, `R15`, `R17` are dynamic!). However, every mechanical gate in `scripts/gate.cjs` activates **immediately** on the first file added:

| Rule / Gate | Enforced Mechanically? | Exact Requirement for New 7th Business System (`src/systems/<new-system>/`) |
| :--- | :--- | :--- |
| **R1** | `arch-check.cjs` | `internal/(<mod>/)?controllers/` cannot import `db`, `*Repository`, `supabase`, or `StorageService`. Controllers call `services/` only. |
| **R2** | `arch-check.cjs` | Zero `console.log`/`warn`/`error`/`info`/`debug`/`trace` in production code. Use `createLogger(...)` from `#shared`. |
| **R3** | `arch-check.cjs` | Zero direct `process.env` reads outside `*(config|env)*` files. Register new vars (credential key ring, worker concurrency, webhook base URL) in `src/shared/config/env.js` and read via `envConfig`. |
| **R4** | `arch-check.cjs` | Narrow guard on `MediaUploadService.js` only (no impact on 7th system). |
| **R5** | Doc + Review | Exclusive table ownership: `internal/db/` owns ONLY the new system's 9 tables. Never SQL-query `public.media`, `public.generations`, `public.wallets`, or `public.transactions`. |
| **R6** | `arch-check.cjs` | Every `supabase/migrations/*.sql` containing `SECURITY DEFINER` MUST include `SET search_path TO 'public', 'pg_temp'` AND `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;`. |
| **R7** | `arch-check.cjs` | Zero `!== false` comparisons in files matching `/media|upload|storage|rollback|reaper|cleanup/i` — use explicit `=== true`. |
| **R8** | `arch-check.cjs` | Zero indented `require(` inside `*Service.js`. Use ESM `import` + constructor DI. |
| **R9** | `arch-check.cjs` | **Every `*Service.js` MUST include `@owns <description>`** (top JSDoc). Missing `@owns` immediately fails `npm run arch` and `npm run catalog`. |
| **R10** | `arch-check.cjs` | External modules can import ONLY `#<new-system>/api` and `#<new-system>/tools` (never `internal/**`). Dynamic: works automatically for any 7th system name not in legacy namespaces. |
| **R11** | `arch-check.cjs` | Files inside `src/systems/<new-system>/internal/**` must NEVER import `#<new-system>/api`, `#<new-system>/tools`, or own `public/*`; use relative imports only. |
| **R12** | `arch-check.cjs` | `@supabase/`, `supabase`, `prisma`, `pg`, `@aws-sdk/`, and any `*Client.js` (except `authClient`) are allowed ONLY in `internal/(<mod>/)?db/**` and `internal/(<mod>/)?storage/**`. **Gotcha:** Never name an OAuth/provider HTTP helper `*Client.js` outside `db/`/`storage/`, and do not name a submodule after `NON_MODULE_INTERNAL_DIRS` (`services`, `controllers`, `db`, `storage`, `ingestion`, `workers`, `middleware`). |
| **R13** | `arch-check.cjs` | `express`, `multer`, and `cookie-parser` inside `src/systems/**` are confined strictly to `public/api.js` and `internal/(<mod>/)?middleware/`. Never pass `req`/`res` into `public/tools.js` or `internal/services/`. |
| **R14** | `arch-check.cjs` | Zero static circular dependencies at both file level and system level (Tarjan SCC). |
| **R15** | `arch-check.cjs` | `package.json#imports` entries targeting `/systems/` must NOT use `*` and MUST end in `public/api.js` or `public/tools.js`. Dynamically permits `"#<new-system>/api"` and `"#<new-system>/tools"`. |
| **R16 / R17** | `arch-check.cjs` | Zero legacy outbound imports; only `src/{api,shared,systems,container.js}` allowed. Automatically allows `src/systems/<new-system>/`. |
| **R18 / R19** | `arch-check.cjs` | `R18` locks legacy `src/systems/workflow-engine/**` (untouched); `R19` locks standalone `src/systems/workspace/**` (guarantees `workspace` can never import the 7th system). |
| **R20 (ADR-0020)** | `arch-check.cjs` | **IMMEDIATELY ACTIVE on `tests/systems/<new-system>/**`!** (`R20_PENDING_SYSTEMS` only exempts `workspace`, while dormant `billing` is skipped separately by `sys === 'billing'` per ADR-0018.) Strictly forbids test imports from `internal/**` or `src/container.js`, forbids `readFileSync`/`readFile(`, and forbids `process.exit(`. All tests MUST hit `#<new-system>/api` and `#<new-system>/tools` public seams with injected boundary fakes! |
| **Optional R21** | Recommended ADR | Consider adding `Rule R21` via `ADR-0021+` to mechanically lock `internal/schema/**` and `internal/core/**` free of Supabase, Redis, BullMQ, and Express (mirroring R18/R19 discipline). |
| **Service Catalog** | `scripts/gen-service-catalog.cjs --check` | Regenerate `docs/agents/service-catalog.md` via `npm run catalog` after adding `*Service.js` or `public/tools.js` exports. |
| **OpenAPI & Postman** | `scripts/gen-openapi.cjs --check` | Export Zod v4 `v1OpenApiRoutes` from `public/api.js`, register in `src/api/docs/openapi.js` + `scripts/gen-openapi.cjs` (`TAG_FOLDER_ORDER`, `TAG_ID_VAR_MAP`, `CAPTURE_VAR_BY_OP`), run `npm run openapi`. Every OpenAPI path must begin with `/v1/`. |
| **Foreign-Refusal Audit** | `tests/architecture/containerAndRoutesAudit.test.js` (`TEST R4-GENERIC`) | Every authenticated `/v1/*` route containing a `:param` MUST have an ownership resolver registered in `src/container.js` AND an explicit foreign-user 404 test registered in `explicitRefusalRoutes`. |
| **Doc Path & Secrets** | `scripts/check-doc-paths.cjs` & `scripts/gate.cjs` | Zero broken file paths in `docs/**/*.md` (escape future paths via fenced blocks, `<placeholder>`, or `<!-- no-check -->`); zero credential literals in diffs; zero skipped tests in `npm test`; add `"tests/systems/<new-system>/*.test.js"` to `package.json#scripts.test`; `arch-baseline.json` must remain `{}`. |

---

## Section 5: Core Engine Mechanics — Classic `WorkflowExecute` + Engine v2 (Ch 2.1 & 2.6)

### 5.1 Canonical Data Flow Model: `WorkflowItem` & `pairedItem` Lineage (`[Verified n8n Pattern]`)

> **V1 Scope Note:** Internally payloads flow as a list of items (`WorkflowItem[]`), while V1 nodes read the first item (`items[0]`, proposed default B1). **`mediaRefs` rule (Locked A7):** `mediaRefs` appear **only after** a future Save node (`workspace.save_media`) persists a generation node's `{ url, mimeType }` output via `#workspace/tools` and returns a permanent `mediaId`—never store expiring provider URLs in `mediaRefs` or run history.

Every payload flowing along an edge between nodes is an ordered array of **Items** (`WorkflowItem[]`):

```ts
export interface WorkflowItem {
  /** Primary JSON-serializable structured payload (capped per-item size) */
  json: Record<string, unknown>;

  /** Compact media pointers owned by #workspace/tools — NEVER raw base64 buffers */
  mediaRefs?: Array<{
    mediaId: string;
    assetId?: string;
    kind: "image" | "video" | "audio" | "file";
    mimeType: string;
    storageUrl?: string; // resolved lazily at execution time; never persisted as expiring signed URL
  }>;

  /**
   * Lineage pointer linking this output item back to the exact upstream input item(s)
   * it came from. Enables exact $node["A"].json.x resolution across filters, splits, merges, and loops.
   */
  pairedItem?:
    | { item: number; input?: number }
    | Array<{ item: number; input?: number }>;
}

/** Standard node return: one WorkflowItem[] per output port (index 0 = main[0], etc.) */
export type NodeOutputData = Array<WorkflowItem[] | null>;
```

**Why `pairedItem` Lineage Is Load-Bearing (`[Verified n8n Pattern]`):**
Suppose Node `A` emits 3 prompts (`[P0, P1, P2]`), Node `B` (`core.condition`) filters out `P1` and emits `[P0, P2]` tagged with `pairedItem: { item: 0 }` and `{ item: 2 }`, and Node `C` evaluates `{{ $node["A"].json.title }}` for output item index `1` (`P2`). Without `pairedItem`, naive index alignment would read `P1`'s title! Walking `pairedItem` pointers backward resolves `P2`'s exact ancestor (`index 2`). In our engine, an executor wrapper automatically attaches default 1:1 `pairedItem` metadata for standard mapping nodes so node authors cannot accidentally drop lineage.

### 5.2 Source-Indexed `connections` Map (`[Verified n8n Pattern]`)

Rather than scanning flat edge arrays (`O(E)`) on every step, connections are indexed by **source node ID** → **port channel** (`main`, `error`, `ai_tool`, `ai_model`) → **output port index** (`0, 1, ...`):

```json
{
  "connections": {
    "n_condition": {
      "main": [
        [ { "node": "n_save_hd", "type": "main", "index": 0, "kind": "normal", "edgeId": "e1" } ],
        [ { "node": "n_rewrite", "type": "main", "index": 0, "kind": "loop_back", "edgeId": "e2" } ]
      ]
    },
    "n_image_gen": {
      "main": [
        [ { "node": "n_merge", "type": "main", "index": 0, "kind": "normal", "edgeId": "e3" } ]
      ],
      "error": [
        [ { "node": "n_notify_err", "type": "main", "index": 0, "kind": "normal", "edgeId": "e4" } ]
      ]
    },
    "n_drive_tool": {
      "ai_tool": [
        [ { "node": "n_agent", "type": "ai_tool", "index": 0, "kind": "subnode", "edgeId": "e5" } ]
      ]
    }
  }
}
```

- **`O(1)` Routing:** Downstream targets for node `X` on port `p` are simply `workflow.connections[X]?.main?.[p] ?? []`.
- **Uniform Multi-Channel Topology:** Handles multi-output branching (`condition`, `switch`, `loop`), error routing (`error[0]`), cyclic loop back-edges (`kind: "loop_back"`), and Engine v2 agent tool attachments (`ai_tool`) using one pure execution graph schema.

### 5.3 Temporary Run State (V1) vs. Serializable Durable State (`DEFERRED (post-V1)`)

> **V1 Run State Rule (Locked A1 / A5 / A11):** During V1 execution, run state is **temporary**—stored in **RAM** in Phase 1 (and later in a **Redis** per-run hash with `EXPIRE`/TTL or BullMQ job data). There is **no Postgres checkpointing, no resume, no `waitingExecution` merge buffer, no `edgeResolution` dead-branch tracking, and no `pendingSuspension` in V1**. Worker crash = run **fails** (`maxStalledCount: 0` + simple stuck-run sweeper). Between nodes, the executor includes a cheap, unimplemented `stopRequested` flag check hook for future cancellation.

#### Conceptual Core Loop (V1 RAM Mental Model)
At its heart, every graph executor runs a simple loop over ready tasks (`queue`/`stack`), fan-in buffers (`waiting`), and completed outputs (`runData`):

```js
// Minimal RAM-only teaching skeleton (no async waits, DB, retries, or dead-branch propagation)
async function runMinimalWorkflow(workflow, registry, startItems = [{ json: {} }]) {
  const runData = {};
  const queue = [];
  const waiting = {};
  const received = {};

  const incoming = (id) => workflow.edges.filter((e) => e.to === id);
  const outgoing = (id) => workflow.edges.filter((e) => e.from === id);
  const byId = (id) => workflow.nodes.find((n) => n.id === id);

  for (const n of workflow.nodes) {
    if (incoming(n.id).length === 0) queue.push({ node: n, items: startItems });
  }

  while (queue.length > 0) {
    const { node, items } = queue.shift();
    const impl = registry.get(node.type);
    try {
      const output = await impl.execute({ items, params: node.params });
      runData[node.id] = { status: "done", output };
      for (const edge of outgoing(node.id)) {
        const next = byId(edge.to);
        waiting[next.id] = [...(waiting[next.id] || []), ...output];
        received[next.id] = (received[next.id] || 0) + 1;
        if (received[next.id] === incoming(next.id).length) {
          queue.push({ node: next, items: waiting[next.id] });
        }
      }
    } catch (err) {
      runData[node.id] = { status: "failed", error: err.message };
      break;
    }
  }
  return runData;
}
```

#### `DEFERRED (post-V1)` — Production Serializable Execution State (`[Verified n8n Pattern]` + `[apiOpenArt Clean-Room Design]`)
*(Preserved as post-V1 reference for when durable wait/resume, branching/merge, or partial re-run enter scope. Not built in V1.)*
In a post-V1 durable engine, the state required to pause, checkpoint, crash-recover, or partially re-run lives in one plain JSON-serializable object (`RunExecutionState`):

```ts
export interface RunExecutionState {
  version: 1;

  /** Ready-to-run node tasks (mirrors n8n nodeExecutionStack) */
  nodeExecutionStack: Array<{
    nodeId: string;
    runIndex: number;
    data: { main: Array<WorkflowItem[] | null> };
    source: { main: Array<{ previousNodeId: string; previousNodeRun: number; previousNodeOutput: number } | null> };
    resumeResponse?: EngineResponse; // Present when resuming an Engine v2 suspended node
  }>;

  /** Fan-in join buffer (mirrors n8n waitingExecution / waitingExecutionSource) */
  waitingExecution: Record<string, Record<number, { main: Array<WorkflowItem[] | null> }>>;
  waitingExecutionSource: Record<string, Record<number, { main: Array<{ previousNodeId: string; previousNodeRun: number; previousNodeOutput: number } | null> }>>;

  /** Dead-Branch Propagation Map — fixes n8n's Silent-Stop Merge Trap */
  edgeResolution: Record<string, "pending" | "delivered" | "skipped">;

  /** Durable per-node state across suspensions/loops (loop cursors, agent message history, composite progress) */
  nodeContextData: Record<string, Record<string, unknown>>;

  /** Compact node outputs indexed by nodeId -> runIndex[] (media via mediaRefs; >64KB JSON via $blobRef) */
  runData: Record<string, Array<{
    runIndex: number;
    status: "succeeded" | "failed" | "skipped";
    startedAt: string;
    finishedAt: string;
    actualCostCredits: number;
    data?: { main?: NodeOutputData; error?: NodeOutputData };
    error?: { code: string; message: string; retryable: boolean };
  }>>;

  /** Active Engine v2 suspension stack (depth capped at 3: Workflow -> Agent/Composite -> Leaf Wait) */
  pendingSuspension?: {
    frameStack: Array<{
      nodeId: string;
      runIndex: number;
      request: EngineRequest;
    }>;
    waitTokenId?: string;
    suspendedAt: string;
  };

  meta: {
    totalSteps: number;
    totalActualCostCredits: number;
    reservedCostCredits: number;
  };
}

/** Final immutable run result returned by WorkflowExecutor (mirrors n8n IRun) */
export interface WorkflowRunResult {
  runId: string;
  userId: string;
  status: "completed" | "failed" | "waiting" | "canceled";
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  finalOutput: NodeOutputData | null;
  runData: RunExecutionState["runData"];
  totalActualCostCredits: number;
  pendingSuspension?: RunExecutionState["pendingSuspension"];
  error?: { code: string; message: string; nodeId?: string; retryable: boolean };
}
```

#### `DEFERRED (post-V1)` — Solving n8n's "Silent Stop / Dropped Branch Trap" (`[Community-Verified n8n Nuance]` → `[apiOpenArt Clean-Room Design]`)
In classic n8n, when an `IF` node routes `true → B → Merge(in 0)` and `false → C → Merge(in 1)`, only one branch fires; `waitingExecution["Merge"]` waits forever for the silent slot and the run terminates without executing `Merge`.
- **Clean-Room Fix:**
  1. Whenever any branching node (`core.condition`, `core.switch`, or `onError: continueErrorOutput`) finishes with empty/null output on port `k`, the executor propagates a **`SKIPPED`** marker along all outgoing edges of port `k` in `edgeResolution`.
  2. Any downstream node whose incoming edges are **all** `skipped` marks itself `skipped` and propagates `skipped` forward.
  3. `core.merge` declares explicit `joinPolicy`:
     - `waitAllActive` *(default)*: Fires once every incoming edge is either `delivered` OR `skipped` (with >= 1 `delivered`). Zero silent hangs!
     - `requireAll`: Fires only if every incoming edge is `delivered`; otherwise marks itself `skipped`.
     - `firstWins`: Fires on the first `delivered` input, ignoring late arrivals.

### 5.4 Lifecycle Hooks — Pure Engine Decoupling & Write-Only `history` Port (`[Verified n8n Pattern]` + `[apiOpenArt Clean-Room Design]`)

The pure `WorkflowExecutor` never imports Postgres, Billing, or HTTP layers. In **V1 (Locked A4)**, lifecycle hooks map strictly onto a write-only **`history` port** provided by `src/systems/<new-system>/internal/services/RunHistoryService.js` (`startRun`, `finishNode`, `finishRun`). The engine **never reads** from `history`, and any history write failure is logged (`runId`) and swallowed—never failing the run.

| Hook | V1 Status | Fires When | V1 `history` Port / Runtime Mapping | Post-V1 (`DEFERRED`) Listeners |
| :--- | :--- | :--- | :--- | :--- |
| `workflowExecuteBefore(runCtx)` | **Active (V1)** | Before first node executes | `history.startRun({ runId, userId, status: 'running', startedAt, ... })` (write-only; errors logged & swallowed) | Emit `run.started` telemetry |
| `nodeExecuteBefore(nodeCtx)` | **Active (V1)** | Before `node.execute()` | Structured log with `runId` + check unimplemented `stopRequested` hook | Upsert `workflow_node_runs`, write-ahead intent, refresh heartbeat |
| `nodeExecuteAfter(nodeCtx, result)` | **Active (V1)** | After node outputs or fails | `history.finishNode({ runId, nodeId, status, cost, error, startedAt, finishedAt })` (no prompts/payloads stored) | Persist `workflow_node_runs`, checkpoint `run_state`, push SSE |
| `workflowExecuteAfter(runCtx, result)` | **Active (V1)** | Terminal nodes done | `history.finishRun({ runId, status: 'completed', finalOutput, totalCost, finishedAt })` | `billingPort.settle(...)`, write `workflow.run.completed` to outbox |
| `workflowExecuteFailed(runCtx, err, result)` | **Active (V1)** | Node/timeout failure | `history.finishRun({ runId, status: 'failed', error, totalCost, finishedAt })` | Partial credit settlement, write `workflow.run.failed` to outbox |
| `nodeExecuteSuspend(nodeCtx, req)` | **`DEFERRED (post-V1)`** | When node yields `WAIT_EXTERNAL`/`WAIT_TIMER` | *Not called in V1* | Persist `external_job_id`, insert `workflow_wait_tokens`, checkpoint `run_state`, CAS `running → waiting` |

### 5.5 `DEFERRED (post-V1)` — Engine v2 Unified Request/Response Suspension Protocol (Unit 2.6)

> [!NOTE]
> **STATUS: DEFERRED (post-V1).** V1 runs pure sequential `execute()` calls with temporary state (no suspension, no `ai.agent`, no composites, no `WAIT_EXTERNAL`/`WAIT_TIMER`). Kept intact below as the architectural target when Engine v2 suspension enters scope.

#### Why Classic `Promise<Item[][]>` Breaks Down (`[Verified n8n Pattern]`)
In classic `WorkflowExecute`, every node returned a monolithic `Promise<Item[][]>`. Complex nodes (AI Agents calling tools, Composites invoking sub-graphs, long-running video generation jobs) were forced either to hide inner `while` loops inside `execute()` (bypassing engine hooks, credentials auditing, billing, and checkpointing) or to hold a live Node.js call stack and BullMQ worker slot open for minutes.

n8n Engine v2 introduced a structured **`EngineRequest` / `EngineResponse`** protocol where a node yields control back to the core engine instead of running hidden sub-loops. We generalize this into a single, clean-room 4-variant suspension/delegation protocol (`[apiOpenArt Clean-Room Design]`):

```ts
export type NodeStepResult =
  | { kind: "output"; outputs: NodeOutputData; actualUsage?: NodeUsageReport }
  | { kind: "request"; request: EngineRequest };

export type EngineRequest =
  | {
      actionType: "EXECUTE_SUBNODES"; // ai.agent invoking 1..N attached ai_tool sub-nodes
      actions: Array<{
        callId: string;
        targetNodeId: string;
        connectionType: "ai_tool";
        inputItems: WorkflowItem[];
      }>;
      checkpointState: Record<string, unknown>; // persisted into nodeContextData[nodeId]
    }
  | {
      actionType: "EXECUTE_COMPOSITE"; // Layer 2 Composite delegating to its Layer 1 inner graph
      compositeId: string;
      compositeVersion: number;
      mappedInputs: Record<string, unknown>;
      checkpointState: Record<string, unknown>;
    }
  | {
      actionType: "WAIT_EXTERNAL"; // Non-blocking async provider job (Phase 4 #models/tools) or webhook
      provider: string;
      externalJobId: string;
      pollStrategy: { initialDelayMs: number; maxDelayMs: number; timeoutMs: number };
      webhookExpected: boolean;
      checkpointState: Record<string, unknown>;
    }
  | {
      actionType: "WAIT_TIMER"; // core.wait delay OR long retry backoff (> 15s)
      resumeAtIso: string;
      checkpointState: Record<string, unknown>;
    };

export interface EngineResponse {
  actionType: EngineRequest["actionType"];
  results: Array<{
    callId?: string;
    status: "succeeded" | "failed";
    items?: WorkflowItem[];
    externalPayload?: Record<string, unknown>;
    error?: { code: string; message: string };
  }>;
  checkpointState: Record<string, unknown>;
}
```

#### Step-by-Step Trace: AI Agent + Async Video Tool Across Two Different Workers
1. Worker A pops `n_agent` from `nodeExecutionStack` and calls `ai.agent.execute(ctx, undefined)`.
2. `ai.agent` calls `#models/tools` `runModel` → LLM emits tool call `generate_video({ prompt: "cyberpunk skyline" })`.
3. `ai.agent` returns `{ kind: "request", request: { actionType: "EXECUTE_SUBNODES", actions: [{ callId: "c1", targetNodeId: "n_video_tool", ... }], checkpointState: { messages: [...], round: 1 } } }`.
4. Core engine enforces `round <= maxToolRounds`, records LLM token usage, saves `checkpointState` to `nodeContextData["n_agent"]`, pushes frame onto `frameStack`, and executes `n_video_tool`.
5. `n_video_tool` submits async job `job_99` (e.g., via `fal`/`runway`/`ltx` in Phase 4) and returns `{ kind: "request", request: { actionType: "WAIT_EXTERNAL", externalJobId: "job_99", ... } }`.
6. **Zero Call-Stack Held:** Core engine saves `frameStack = [n_agent(c1), n_video_tool(job_99)]` into Postgres `run_state` + `workflow_wait_tokens`, transitions `workflow_runs → waiting`, and Worker A immediately moves to another user's run!
7. 2 minutes later, webhook/poller atomically consumes the wait token → Worker B loads `run_state` → calls `n_video_tool.resume(ctx, externalResult)` → pops leaf frame → builds `EngineResponse` → pushes `n_agent` back onto `nodeExecutionStack` with `resumeResponse`.
8. `ai.agent.execute(ctx, resumeResponse)` reads its saved `checkpointState` + tool observation → returns `{ kind: "output", outputs: [...] }` → downstream nodes continue!

#### Proactive Mitigations for Known n8n Engine v2 Pitfalls (`[Community-Verified n8n Nuance]`)
1. **Nested `EngineRequest` Crash:** Classic n8n agents failed when an attached tool itself yielded an `EngineRequest`. **Our Fix:** Explicit bounded `frameStack` (max depth 3: `UserWorkflow → Agent/Composite → Leaf Wait`), unwinding cleanly on resume.
2. **`retryOnFail` Clobbering Iteration Metadata:** Distinguish **`turnRetry`** (retries only the failed step while preserving `checkpointState`) vs. **`fullNodeRetry`** (only when `checkpointState` is empty).
3. **Resource Cleanup Before Yield:** Any scratch file or stream is strictly scoped to a single `execute()` invocation and disposed in `finally` before returning `{ kind: "request" }`.

### 5.6 `DEFERRED (post-V1)` — Partial Execution, Pinning & `recreateNodeExecutionStack` (`[Verified n8n Pattern]`)

> [!NOTE]
> **STATUS: DEFERRED (post-V1).** Partial re-run and `pinData` are backend-engine replay capabilities preserved for post-V1 (allowing callers to re-run from a dirty node without re-paying for upstream outputs).

Enables post-V1 **"Test Single Node"** and **"Re-run From Node"** tools without re-paying for upstream image/video generations:
- **`pinData` (`Record<nodeId, WorkflowItem[]>`):** Frozen mock/cached outputs attached to nodes in editor mode. Encountering a pinned node bypasses `execute()` and emits pinned items immediately at `0` credits.
- **`runPartialWorkflow({ workflow, previousRunData, dirtyNodeIds, pinData, destinationNodeId })`:**
  1. Build `DirectedGraph` from `workflow.connections`.
  2. Compute the minimal backward ancestor subgraph reaching `destinationNodeId`.
  3. Mark every node in `dirtyNodeIds` (edited params) and all its descendants as requiring execution; treat clean ancestors with valid `previousRunData` (or `pinData`) as frozen boundary outputs.
  4. `recreateNodeExecutionStack(subgraph, cleanRunData, pinData)` seeds `nodeExecutionStack` at the dirty frontier and enters the exact same `stepLoop()`.

---

## Section 6: Foundational Engine Engineering (Units 0.2–0.6 in Full Technical Depth)

### 6.1 Unit 0.2 — Orchestration vs. Choreography, Dynamic Scheduling & Formal State Machines

> **V1 Execution Scope (Locked A1 / A5 / Proposed B5 / B7):**
> - **V1 Scheduling:** Sequential execution, one node at a time (no `condition`, `merge`, `loop`, or `wait` in V1). Between nodes, the executor checks a cheap, unimplemented `stopRequested` hook.
> - **V1 Run States (Proposed B7):** `pending`, `running`, `completed`, `failed` (node states add `skipped`). **`canceling` and `canceled` are REMOVED from V1** (user `cancel` is DEFERRED post-V1 due to open credit semantics; future rule = charge nodes completed or in progress, refund the rest).
> - **DEFERRED (post-V1):** Full 10-state machine (`admitted`, `waiting`, `canceling`, `canceled`, `crashed`), dynamic fan-in/merge scheduling, bounded cycles, and transactional outbox choreography (`public.workflow_events_outbox`) — preserved below as future reference.

- **Orchestration (Intra-System):** One explicit state machine (`WorkflowExecutor`) controls execution order, retries, timeouts, and error handling. Nodes are passive stateless workers transforming input items into outputs.
- **Choreography (`DEFERRED (post-V1)` — Cross-System Only):** After a run completes, fails, crashes, or waits, the runtime writes domain events (`workflow.run.completed`, `workflow.run.failed`, `workflow.run.crashed`, `workflow.run.waiting`) to `public.workflow_events_outbox` inside the same Postgres transaction. Downstream listeners consume events asynchronously—preserving strict unidirectional dependencies (Rule R14).

**Why Static Topological Waves Are Replaced by Dynamic Stack Scheduling:**
Legacy static Kahn waves (as in legacy `src/systems/workflow-engine/`) fail as soon as a workflow introduces conditional routing (`core.condition`/`core.switch`), conditional error branches (`onError: continueErrorOutput`), bounded refinement/batch cycles (`core.loop` / Critic-Retry), or dynamic fan-in joins (`core.merge`). Instead:
1. **Compile-Time Guard (`DirectedGraph` + Tarjan SCC):** At save, publish, and intake time, compute all strongly connected components. Every cycle MUST traverse an explicitly declared loop-controller node (`core.loop`) or back-edge (`kind: "loop_back"`) carrying a finite `loopGuard: { maxIterations, maxCostCredits }`. Unguarded cycles fail fast with `400 WorkflowCompilationError`.
2. **Runtime Dynamic Scheduler:** Drives execution via `nodeExecutionStack` + `waitingExecution` + `edgeResolution` (`SKIPPED` propagation), optionally executing independent ready branches concurrently up to a bounded intra-run limit (e.g., `maxParallelBranches = 4`) while checkpointing atomically after each node step.

#### `DEFERRED (post-V1)` — Formal State Machine 1: Full Multi-Worker `workflow_runs.status` (`RunState`)
*(V1 uses ONLY `pending`, `running`, `completed`, `failed` — proposed default B7. The extended 10-state machine below is preserved for post-V1 queueing, wait/resume, and cancel.)*

| State | Terminal? | Semantics |
| :--- | :--- | :--- |
| `pending` | No | Run created; `execution_snapshot` & `pricing_snapshot` frozen; awaiting quota check & optional credit hold (`#billing/tools`). |
| `admitted` | No | Passed Tier-1 per-user cap & credit hold; awaiting Tier-2 Fair Dispatcher promotion into BullMQ. |
| `queued` | No | BullMQ ID-only job enqueued onto `wf-exec-jobs`; waiting for stateless worker claim. |
| `running` | No | Active worker holds lease (`worker_id`, `lease_token`, `heartbeat_at`); stepping through nodes. |
| `waiting` | No | Cleanly suspended on `WAIT_EXTERNAL` or `WAIT_TIMER` (active `workflow_wait_tokens` row); worker slot **released**. |
| `canceling` | No | Cancellation requested while `admitted`, `queued`, `running`, or `waiting`; draining active step or revoking token. |
| `completed` | **Yes** | Stack drained, zero active waits, final output persisted, credits settled. |
| `failed` | **Yes** | Unhandled error (`stopWorkflow`), quota breach, or wait expiry; succeeded nodes settled & remainder refunded. |
| `canceled` | **Yes** | Cleanly aborted via user cancel; external jobs best-effort canceled; partial credits settled. |
| `crashed` | **Yes** *(reconcilable)* | Worker died (SIGKILL/OOM/lease expired); Watchdog inspects provider before deciding safe resume vs. fail & credit reconciliation. |

**Legal Transition Table (`workflow_runs`):**

| From | Allowed To | Guard / Trigger | Side Effects |
| :--- | :--- | :--- | :--- |
| `pending` | `admitted`, `queued`, `failed` | Quota & optional `reserveCredits` pass → `admitted` (or `queued` in direct mode); intake/hold failure → `failed` | Freeze snapshots; record `PENDING` `DEBIT` hold via `#billing/tools` (`public.transactions`) when enforced |
| `admitted` | `queued`, `canceling`, `failed` | Fair Dispatcher promotes run into BullMQ → `queued`; user cancels → `canceling` | Enqueue `{ runId }` into BullMQ `wf-exec-jobs` |
| `queued` | `running`, `canceling`, `failed` | Worker atomic CAS `queued → running`; cancel → `canceling`; dispatch error → `failed` | Set `worker_id`, `lease_token`, `started_at`, `heartbeat_at` |
| `running` | `waiting`, `completed`, `failed`, `canceling`, `crashed` | Yield `WAIT_EXTERNAL`/`WAIT_TIMER` → `waiting`; stack empty → `completed`; fatal error → `failed`; cancel → `canceling`; stale lease → `crashed` | Checkpoint `run_state`; release lease on `waiting`/terminal |
| `waiting` | `queued`, `canceling`, `failed`, `crashed` | Webhook/poller/timer atomically consumes `workflow_wait_tokens` → CAS `waiting → queued`; deadline expired → `failed` | Mark wait token `consumed`; re-enqueue `{ runId, resumeTokenId }` |
| `canceling` | `canceled` | Active step exits or wait tokens revoked | Settle succeeded nodes only; refund remaining hold |
| `crashed` | `queued` *(reconciled)*, `failed` | Watchdog verifies external job status via `reconcile()` → safe resume (`queued`) OR fail (`failed`) | Audit log; credit reconciliation |
| `completed`, `failed`, `canceled` | *(none)* | Immutable terminal states enforced by SQL CAS `WHERE status NOT IN (...)` | Emit single transactional outbox event |

#### `DEFERRED (post-V1)` — Formal State Machine 2: `workflow_node_runs.status` (`NodeRunState`)
*(In V1, per-node status/cost/error lives inside `workflow_runs.node_summaries` JSONB with states `pending`, `running`, `succeeded`, `failed`, `skipped`. Separate `workflow_node_runs` table & `waiting_external` transitions are DEFERRED post-V1.)*

Indexed uniquely by `(run_id, node_id, run_index)` (where `run_index` increments on every loop iteration):

```text
pending ─▶ running ─▶ waiting_external ─▶ running (resumed) ─▶ succeeded
        │          ├─▶ retrying ─▶ running                   ├─▶ failed
        │          ├─▶ succeeded                             └─▶ canceled
        │          ├─▶ failed
        │          └─▶ canceled
        └─▶ skipped (all incoming branches dead)
```

- **Strict Write-Ahead Invariant:** `idempotency_key` and `intent_written_at` are committed in `running` **before** calling any external provider, and `external_job_id` is committed atomically **before** entering `waiting_external`.
- **Single-Winner Resume Invariant:** Transitioning `waiting_external → running` occurs **only** after the matching `workflow_wait_tokens` row is atomically claimed (`status = 'active' → 'consumed'`).

---

### 6.2 Unit 0.3 — Loop Engineering: All 3 Loop Classes Strictly Isolated

Conflating the three uses of "loop" is a top cause of runaway credit burn and deadlocked engines. Each class has distinct ownership and hard guards:

#### Class 1: Engine Dispatch Loop (`WorkflowExecutor.stepLoop()`)
- The outer `while (state.nodeExecutionStack.length > 0)` loop advancing the graph.
- **Hard Guards:** Every node step increments `state.meta.totalSteps`; exceeding `maxTotalSteps` (default `200`, hard ceiling `500`) halts the run with `QUOTA_BUDGET ('MAX_STEPS_EXCEEDED')`. Checks `ctx.signal.aborted` and DB cancel flag before every step. Never sleeps inside the loop for long waits—always yields `{ kind: "request" }`.

#### Class 2 (`DEFERRED (post-V1)`): Workflow-Level Loops (Batch Iteration & Critic-Writer Refinement)
1. **Batch / Collection Iteration (`core.loop` — mirrors n8n `SplitInBatches` `[Verified n8n Pattern]`):**
   - Two named output ports: `main[0]` (`loop`) emits the current batch (`batchSize`, default `1`) feeding back via a `kind: "loop_back"` edge; `main[1]` (`done`) fires **once** after all batches complete with aggregated results.
   - Durable cursor lives in `run_state.nodeContextData[nodeId]`:
     ```json
     {
       "cursor": 2,
       "totalItems": 10,
       "batchSize": 1,
       "iteration": 2,
       "accumulatedOutputs": [],
       "loopCostCredits": 14.5
     }
     ```
   - Survives worker crashes and multi-minute async waits mid-iteration seamlessly.
2. **Critic-Writer Quality Refinement Loop (Conditional Back-Edge):**
   - Example: `Draft Prompt (ai.llm) → Generate Image (media.image) → Vision Critic (ai.llm) → core.condition (score >= 8?)`: `true` (`main[0]`) → `workspace.save_media`; `false` (`main[1]`) → back-edge (`kind: "loop_back"`) to `Draft Prompt` passing `$loop.lastFeedback`.
   - **Mandatory Compile-Time & Runtime Guards:**
     - Every cycle MUST carry `loopGuard: { maxIterations, maxCostCredits }`.
     - Platform hard ceiling clamps `maxIterations` (`<= 10` for AI media loops; `<= 50` for pure data loops).
     - Pre-run `estimateCost` multiplies the loop body's upper-bound cost by `min(maxIterations, expectedBatches)` (bounded by `maxRunCostCredits`) so a refinement loop can **never** overspend its reserved hold.
     - Each pass increments `run_index` (`0, 1, 2...`), giving every pass its own `workflow_node_runs` row and unique `idempotency_key` (`sha256(runId:nodeId:runIndex:attemptGroup)`).

#### Class 3 (`DEFERRED (post-V1)`): Agent / Tool Loop (`ai.agent` via Engine v2)
- Handled strictly through Engine v2 `EXECUTE_SUBNODES` (Section 5.5)—never an unmanaged `while(true)` loop inside `node.execute()`.
- Hard caps: `maxToolRounds` (default `5`, ceiling `15`), `maxTotalTokens`, and engine-enforced capability & cost checks on every tool round.

---

### 6.3 Unit 0.4 — Reliability, Fault Tolerance, Idempotency & Crash Handling

> **V1 Reliability Scope (Locked A1 / A5 / A17 / Proposed B4 / B8 / B9):**
> - **Strict Fail-Fast — ZERO Engine Retries (Locked A17):** When any node fails, the engine stops/closes the run immediately without retrying. Connection/network retries (e.g., bad connection, HTTP 429/5xx) are strictly the responsibility of the individual **node** or **provider** (`#models/tools` already runs jittered retry + circuit breaker inside `modelRunner.js`), keeping each component strictly in its own job. Uniform error objects still carry a `transient` vs. `permanent` kind for observability.
> - **Timeouts (Safety Stop, NOT User Cancel):** Per-node timeout (LLM `60 s`, proposed B8) + max total run duration (`30 min`, proposed B8).
> - **Crash = Fail + Simple Sweeper:** Keep **`maxStalledCount: 0`** (never blindly re-run a crashed worker's job). Add a simple **stuck-run sweeper** that marks any run stuck `running` beyond max total run duration as `failed`. Run-state keys in Redis (once introduced in Phase 3) receive an `EXPIRE` TTL.
> - **DEFERRED (post-V1):** Write-Ahead External Job Intent, Watchdog crash reconciliation (`node.reconcile`), and `onError` (`continueRegularOutput`/`continueErrorOutput`) routing — preserved below as future reference.

#### `DEFERRED (post-V1)` — Standardized 6-Class Error Taxonomy & Engine Backoff Reference (`[apiOpenArt Clean-Room Design]`)
*(Note: Per Locked A17, the engine itself does **not** perform automatic retries—network/connection retries live inside providers/nodes. The table below is preserved strictly as reference for error classification and optional post-V1 `onError` branch routing.)*

| Error Class | Examples | Engine Auto-Retry? | Routeable via `onError`? | Credits Charged? |
| :--- | :--- | :--- | :--- | :--- |
| **`TRANSIENT`** | HTTP `429`, `502`, `503`, `504`, `ECONNRESET`, `ETIMEDOUT`, provider queue saturated | **Yes** (bounded full-jitter backoff) | After retries exhausted | No (unless provider confirmed billable job) |
| **`PERMANENT_INPUT`** | `400` invalid prompt, NSFW/safety policy refusal, schema validation failure | **No** (fail immediately) | Yes (`continueErrorOutput` / `continueRegularOutput`) | No |
| **`AUTH_CREDENTIAL`** | `401` revoked OAuth token (after 1 lock-protected refresh), `403` missing Drive/Notion scope | **No** (max 1 automatic OAuth refresh) | Yes | No |
| **`QUOTA_BUDGET`** | Insufficient credits, `MAX_STEPS_EXCEEDED`, `MAX_LOOP_COST`, payload over byte cap | **No** (hard stop) | **No** (overrides `onError` to prevent budget bypass) | Prior succeeded nodes only |
| **`EXTERNAL_TIMEOUT`** | Async provider job still pending past `asyncWaitTimeoutMs` | **No blind re-submit** — fail or `reconcile` | Yes | Per provider reconciliation |
| **`INFRA_CRASH`** | Worker SIGKILL/OOM, BullMQ lock expiry (`maxStalledCount: 0`) | **Watchdog-only** (reconcile-before-resume) | No | Reconciled via Watchdog |

#### AWS Full-Jitter Retry Backoff & Three-Tier Timeouts
```text
baseDelayMs   = min(maxDelayMs, initialDelayMs * (backoffFactor ^ (attempt - 1)))
actualDelayMs = randomUniform(0, baseDelayMs)   // AWS Full Jitter (prevents provider thundering herds)
```
- **Short backoffs (`<= 15s`):** Abortable in-worker sleep (only if within remaining BullMQ lock budget).
- **Long backoffs (`> 15s`):** Engine yields `WAIT_TIMER` (`resumeAtIso = now + actualDelayMs`), persists checkpoint, and releases the worker slot via BullMQ delayed wakeup.
- **Three-Tier Timeout Hierarchy:**
  1. **Provider / HTTP Request Timeout:** e.g., `30s` for LLM/submit calls, `10s` for Drive/Notion APIs.
  2. **Synchronous Node Step Timeout:** default `60s` (or longer for Stage-1 blocking video runners), enforced via `AbortController` (`ctx.signal`).
  3. **Async Wait Deadline & Overall Run Wall-Clock TTL:** e.g., `15 min` for video wait tokens (`workflow_wait_tokens.expires_at`); `30 min`–`24 hr` overall run TTL (`workflow_runs.expires_at`).

#### `DEFERRED (post-V1)` — Write-Ahead External Job Intent (Protecting User Money Against Crashes)
Solves the classic double-billing crash scenario (Course Ch 2.4: *"Image/Video node submitted a job to an AI provider, then the worker died before recording the result"*):

```mermaid
sequenceDiagram
  participant W as Worker (Executor)
  participant DB as Postgres (workflow_node_runs)
  participant M as #models/tools -> Provider (fal / runway / ltx)

  Note over W,DB: Phase A: Write-Ahead Intent BEFORE External Call
  W->>DB: UPDATE workflow_node_runs SET status='running', idempotency_key=sha256(runId:nodeId:runIndex:attemptGroup), intent_written_at=now()
  Note over W,M: Phase B: Submit External Job (passing idempotencyKey + callbackUrl when supported)
  W->>M: submitGenerationJob({ modelId, params, idempotencyKey, webhookUrl })
  M-->>W: { externalJobId: "runway_task_987", status: "queued" }
  Note over W,DB: Phase C: Persist External Job ID + Wait Token Atomically (Single TX)
  W->>DB: TX 1/3: UPDATE workflow_node_runs SET status='waiting_external', external_job_id='runway_task_987'
  W->>DB: TX 2/3: INSERT workflow_wait_tokens (run_id, node_run_id, external_job_id, token_hash, expires_at)
  W->>DB: TX 3/3: UPDATE workflow_runs SET status='waiting', run_state=...
  Note over W: Worker releases BullMQ slot cleanly!
```

#### `DEFERRED (post-V1)` — Crash Recovery & Watchdog Reconcile (`maxStalledCount: 0` `[Community-Verified n8n Nuance]` + `[apiOpenArt Clean-Room Design]`)
*(In V1, `maxStalledCount: 0` is retained, but crash handling uses ONLY the simple stuck-run sweeper marking runs stuck `running` beyond max run duration as `failed` — zero resume and zero provider reconciliation. The full 4-case Watchdog reconciler below is DEFERRED post-V1.)*
- **Explicit Course Correction:** BullMQ workers MUST set **`maxStalledCount: 0`** (matching both n8n's safe production behavior and existing `src/systems/generation/internal/workers/useCaseWorker.js`). BullMQ **never** blindly re-queues a stalled job after an OOM/SIGKILL, because blind replay can duplicate paid AI generations or external emails! <!-- no-check -->
- **Watchdog / Reaper Service** (runs every 30–60s) scans `workflow_runs WHERE status = 'running' AND heartbeat_at < now() - leaseTimeout` (e.g., `90s`):
  1. Atomically claims the stale run via CAS (`FOR UPDATE SKIP LOCKED`) and inspects its latest `workflow_node_runs` row:
  2. **Case 1 — Last node already `succeeded`** (crashed between node checkpoint and next step): Safe to resume! Enqueue `{ runId }` directly from persisted `run_state`.
  3. **Case 2 — Last node is `waiting_external` with `external_job_id` recorded:** Return run to `waiting`; webhook/poller completes it.
  4. **Case 3 — Last node was `running` AND `external_job_id` IS recorded:** Call `node.reconcile(ctx, externalJobId)` to query provider state (`succeeded` → finish node & resume; `processing` → move to `waiting_external`; `failed` → apply `onError` policy). **Never re-submit!**
  5. **Case 4 — Last node was `running` AND `external_job_id` IS NULL** (died inside the HTTP submit window):
     - If `node.description.idempotent === true` (pure transform, read, or provider supports idempotency key): safe to retry with the **identical** `idempotency_key`.
     - If side-effectful without provider idempotency (e.g., Send Email, non-idempotent POST): **DO NOT auto-retry.** Mark node `failed (AMBIGUOUS_CRASH)` and run `crashed` (routable to manual operator review), settle confirmed succeeded nodes only, and emit `workflow.run.crashed`.

#### `DEFERRED (post-V1)` — Node-Level `onError` Policies (`[Verified n8n Pattern]`)
1. `stopWorkflow` *(default)*: Halts run immediately, invokes `workflowExecuteFailed`, settles partial credits.
2. `continueRegularOutput`: Emits `{ json: { error: { code, message, nodeId } }, pairedItem }` on `main[0]`.
3. `continueErrorOutput`: Emits succeeded items on `main[0]` and failed items on dedicated `error[0]` port for error-handling branches. *(Always overridden by `QUOTA_BUDGET` errors.)*

---

### 6.4 `DEFERRED (post-V1)` — Durable Wait/Resume, Anti-Bloat Spill & `#models/tools` Async Provider Path

> [!NOTE]
> **STATUS: DEFERRED (post-V1).**
> - **V1 State (Locked A1 / A7 / A11):** Temporary run state lives in **RAM** in Phase 1 (and later **Redis** with `EXPIRE` TTL; verify provider `maxmemory-policy noeviction` + persistence). Postgres stores **history only** (no prompts/payloads, no checkpointing, **no large-blob spill in V1**, no `workflow_wait_tokens`, no durable wait/resume).
> - Preserved below as post-V1 architecture reference for Phase 4 non-blocking 3-minute AI provider jobs.

#### Control-Plane State vs. Heavy Payload Spill (`DEFERRED (post-V1)` — Fixing n8n's `execution_data` Bloat `[Community-Verified n8n Nuance]`)
- `workflow_runs.run_state` holds **control-plane state ONLY** (`nodeExecutionStack`, `waitingExecution`, `edgeResolution`, `nodeContextData`, compact outputs `<= 64 KB` per item).
- Images, videos, and audio are **never** base64-embedded in Postgres JSONB—they live in `#workspace/tools` object storage and travel strictly as compact `mediaRefs`.
- Large text/JSON payloads (`> 64 KB`) spill out-of-line via `{ $blobRef: "runs/<runId>/nodes/<nodeId>/out", bytes }` *(storage backend choice tracked as Open Question #6 in Section 13.2 due to `StoragePathResolver.ALLOWED_STORAGE_FOLDERS` magic-byte checks)*.

#### CRITICAL RECONCILIATION: The `#models/tools` Async Provider Gap & Exact Two-Stage Path (`[Code-Verified Repo Fact]` + `[apiOpenArt Clean-Room Design]`)
As verified in Section 2.4B, all 5 real providers in `src/systems/models/` (`fal`, `google`, `higgsfield`, `ltx`, `runway` — 102 manifests, **zero WaveSpeed**) currently execute via **blocking** `#models/tools` unified `runModel` calls (45s–600s), and `#models/tools` exposes **zero** decoupled `submitGenerationJob` / `getGenerationJobStatus` / webhook primitives today.

To avoid blocking Phase 1–3 delivery on System 2 refactoring while guaranteeing true non-blocking scalability in Phase 4, the engine adopts an explicit **Two-Stage Async Provider Path**:

| Stage | Target Phases | How `media.image` & `media.video` Execute | Engine v2 Suspension Status |
| :--- | :--- | :--- | :--- |
| **Stage 1: Blocking Adapter (Zero Changes to `models`)** | Phases 1–3 | Nodes call existing `#models/tools` unified `runModel` directly with `modelId`, `abortSignal` + `idempotencyKey`. Works Day 1 across all 102 models (`fal`, `google`, `higgsfield`, `ltx`, `runway`). | `WAIT_TIMER` (`core.wait`, >15s retry backoffs), webhook waits, and human-approval waits are **already 100% non-blocking** in Engine v2! |
| **Stage 2: Non-Blocking Provider Primitives (`#models/tools` Extension)** | Phase 4 | Add optional additive tools to `#models/tools`: `submitGenerationJob({ modelId, params, webhookUrl, idempotencyKey })` → `{ externalJobId, provider, mode: "async" | "sync", result? }` and `getGenerationJobStatus({ provider, externalJobId })` → `{ status, output?, error? }`. Priority providers whose SDKs/bindings already support it internally: **`fal`** (`client.queue.submit` + `webhookUrl`), **`runway`** (`createdTask.id` + `client.tasks.retrieve`), **`ltx`** (`endpoint` + `statusEndpoint`). | `media.image` and `media.video` return `WAIT_EXTERNAL` in `< 2s`, releasing BullMQ worker slots completely during 3–10 minute renders and enabling crash-safe `node.reconcile(ctx, externalJobId)`! |

#### End-to-End Durable Wait/Resume Protocol (Webhook Fast Path + Poller Fallback)

```mermaid
sequenceDiagram
  participant API as Main API (/v1/webhooks/resume/:token)
  participant Q as BullMQ (wf-exec-jobs)
  participant W1 as Worker A
  participant W2 as Worker B
  participant DB as Postgres
  participant P as AI Provider (Stage 2 #models/tools: fal/runway/ltx)
  participant Poll as WaitPoller (Fallback)

  W1->>P: submitGenerationJob(video, callbackUrl=/v1/webhooks/resume/{rawToken})
  P-->>W1: { externalJobId: "fal_req_42" }
  Note over W1,DB: Atomic Suspension Transaction
  W1->>DB: TX 1/3: UPDATE workflow_node_runs SET status='waiting_external', external_job_id='fal_req_42'
  W1->>DB: TX 2/3: INSERT workflow_wait_tokens (token_hash=sha256(rawToken), next_poll_at=+15s, expires_at=+15m)
  W1->>DB: TX 3/3: UPDATE workflow_runs SET status='waiting', run_state=...
  Note over W1: Worker A releases slot in under 2s & picks up next user's run!

  alt Fast Path: Provider Webhook Arrives
    P->>API: POST /v1/webhooks/resume/{rawToken} (signature/HMAC verified)
    API->>DB: Atomic CAS: UPDATE workflow_wait_tokens SET status='consumed', external_payload=... WHERE token_hash=? AND status='active' RETURNING *
    API->>DB: CAS: UPDATE workflow_runs SET status='queued' WHERE id=? AND status='waiting'
    API->>Q: Enqueue { runId, resumeTokenId }
  else Fallback Path: Provider Lacks Webhooks or Delivery Dropped
    Poll->>DB: SELECT * FROM workflow_wait_tokens WHERE status='active' AND next_poll_at <= now() FOR UPDATE SKIP LOCKED
    Poll->>P: getGenerationJobStatus("fal", "fal_req_42") (backoff: 5s -> 10s -> 20s -> 30s)
    alt Still Processing
      Poll->>DB: UPDATE workflow_wait_tokens SET next_poll_at = now() + backoff, poll_attempts += 1
      Note over Poll: Also invokes billingPort.extendHold(runId, 300) when billing enforced!
    else Terminal (Succeeded or Failed)
      Poll->>DB: Atomic CAS: UPDATE workflow_wait_tokens SET status='consumed', external_payload=... WHERE id=? AND status='active' RETURNING *
      Poll->>DB: CAS: UPDATE workflow_runs SET status='queued' WHERE id=? AND status='waiting'
      Poll->>Q: Enqueue { runId, resumeTokenId }
    end
  end

  Q->>W2: Deliver { runId, resumeTokenId }
  W2->>DB: Load workflow_runs + run_state + consumed wait token payload
  W2->>W2: Fresh WorkflowExecutor -> node.resume(ctx, externalResult) -> persist via #workspace/tools -> continue stepLoop()!
```

**Dual-Path Race Immunity:** Both the webhook handler and `WaitPoller` race on the exact same atomic Postgres CAS (`WHERE id = $1 AND status = 'active' RETURNING *`). Exactly **one** caller wins and enqueues `{ runId, resumeTokenId }`; the loser sees `0 rows` and returns `200 OK (idempotent noop)`.

---

### 6.5 Unit 0.6 — Concurrency, Queueing & Production Operations

> **V1 Concurrency & Redis Scope (Locked A1 / A11 / A16 / A21):**
> - **Zero Per-User Caps Inside the Engine (Locked A16):** The engine does **not** enforce per-user concurrency caps or user quotas—it takes work and executes it cleanly (any per-user limits belong strictly to external callers outside the engine).
> - **Redis + BullMQ Directly From Day 1 (`3–6` parallel runs):** One dedicated BullMQ `flowWorker` pulls jobs from queue `flow-runs` (`concurrency: 3–6`, `attempts: 1`, `removeOnComplete: true`, `maxStalledCount: 0`) and safely runs `3–6` concurrent flows via isolated `FlowExecutor` instances (`npm test` injects in-memory fakes per `Rule R20`, with zero throwaway RAM queue code).
> - **Redis Config & History Split:** Redis stores BullMQ queueing + lightweight live status keys (`flow:run:{runId}` with `EXPIRE` TTL — verify production Redis enforces **`maxmemory-policy noeviction`** and **persistence**). Postgres remains history-only (`public.flow_runs`).
> - **DEFERRED (post-V1):** Two-Tier Weighted Round-Robin Fair Dispatcher — preserved below as future reference if multi-tenant queueing moves inside the runtime later.

- **Node.js Async I/O Profile:** Workflow steps are overwhelmingly I/O-bound (LLM calls, future node calls, Postgres history writes). With zero user-executed JS (D9), one Node.js worker safely runs `3–6` concurrent isolated `FlowExecutor` instances without starving event-loop heartbeats.
- **Exact 4-Bucket Temporary Data Lifecycle (Settled — Manager RAM / BullMQ Job / Redis Status Hash / Worker RAM):**

| Storage Bucket | Owner Inside `flow-engine` | Exact Data Held | Lifetime & Cleanup |
| :--- | :--- | :--- | :--- |
| **1. Manager RAM** | `FlowManagerService` | Request `flow` + `input` strictly during validation, `structuredClone` snapshot, and BullMQ enqueue | Freed in **milliseconds** immediately after returning `{ runId, status: "pending" }` (live status moves to Redis `ActiveRunsStore`). |
| **2. Redis — BullMQ Job (`flow-runs`)** *(V1 Active)* | `FlowManagerService` → `flowWorker` | Delivery envelope ONLY: `{ runId, userId, snapshot, input }` (`attempts: 1`, `removeOnComplete: true`, `maxStalledCount: 0`) | Never mutated during execution; deleted on completion; never replayed on crash (`maxStalledCount: 0`). |
| **3. Redis — Status Hash (`flow:run:{runId}`)** *(V1 Active)* | `ActiveRunsStore` | Lightweight live status ONLY: `{ runId, userId, status, currentNode, startedAt }` answering fast live `getStatus` across processes (falls back to `RunHistoryService.getRun` after completion/expiry) | Auto-deleted via **`EXPIRE` TTL** (verify Redis `maxmemory-policy noeviction` + persistence). Never stores intermediate node payloads. |
| **4. Worker RAM (`FlowExecutor`)** | `FlowExecutor` + `NodeExecutionContext` | Frozen `snapshot`, `$trigger`, and **all intermediate node outputs (`runData`: Node 1 → Node 2)** strictly while executing | Isolated per run (`3–6` parallel runs/worker); cleared **100% in `finally`** on success or failure; lost cleanly on worker crash (`StuckRunSweeperService` fails row after 30 min). |
| **5. Postgres (`public.flow_runs`)** | `RunHistoryService` → `flowRunRepository` | Final history archive ONLY: `status`, `total_cost_credits`, compact `final_output`, `error_summary`, `node_summaries` JSONB (no prompts/payloads), `created_at` | Persistent archive; engine writes via write-only `history` port and never reads it to execute. |

#### `DEFERRED (post-V1)` — Two-Tier Multi-Tenant Admission & Weighted Fair Scheduling (`[apiOpenArt Clean-Room Design]`)
Because n8n's native Bull concurrency only bounds jobs **per worker** (`--concurrency=N`), one noisy user queuing 100 runs can starve every other tenant. We solve fairness on open-source **BullMQ + Postgres** (no BullMQ Pro needed):

1. **Tier 1 — Per-User Active Run Admission Gate:**
   - Inside a Postgres transaction, acquire a **transaction-scoped** advisory lock `pg_advisory_xact_lock(hashtext(userId))` *(transaction-scoped locks are safe behind Supabase Supavisor / PgBouncer transaction pooling, whereas session-scoped `pg_advisory_lock` is NOT)*.
   - Count active runs `WHERE user_id = $1 AND status IN ('admitted', 'queued', 'running')` against `maxActiveRunsPerUser` (Free `2`, Pro `5`, Enterprise `15`) and separate `status = 'waiting'` against `maxWaitingRunsPerUser` (Free `5`, Pro `15`, Hard `50`). Reject overflow immediately with `429 Too Many Requests` + `Retry-After`.
2. **Tier 2 — Weighted Round-Robin Fair Dispatcher:**
   - Admitted runs enter Postgres with `status = 'admitted'`.
   - A lightweight leader-leased Fair Dispatcher promotes runs `admitted → queued` into BullMQ `wf-exec-jobs` only while `bullmq_waiting_count < 2 * totalWorkerConcurrency`, picking **1 run per distinct active `user_id`** in round-robin order (weighted by plan tier, ordered by `last_dispatched_at ASC`).
   - Result: User B submitting 1 workflow behind User A's 20 queued workflows runs on the very next dispatch tick!

#### Postgres Sizing & Graceful Shutdown (`SIGTERM` / `SIGINT`)
- **Connection Pool Formula:** `required_connections >= (num_workers * (worker_concurrency + 2)) + (num_api_instances * api_pool_size) + watchdog_connections` (route through Supavisor/PgBouncer transaction pooling; never use session-level locks).
- **Graceful Shutdown Protocol (`shutdownGraceMs = 45_000`, via `envConfig`):**
  1. Call `worker.pause()` to stop claiming new BullMQ jobs.
  2. Signal active executors to finish the **current** node step, checkpoint `run_state` to Postgres, and if remaining items sit on `nodeExecutionStack`, cleanly CAS `running → queued` and re-enqueue `{ runId }`.
  3. Close Redis & DB clients cleanly and exit `0`.

---

## Section 7: Node Contract, Registry, Versioning & 3-Layer Model (Ch 4.1 + Part 2)

### 7.1 Canonical `INodeDefinition` Contract

Combines n8n's pure-data `description` + `execute` split (`[Verified n8n Pattern]`) with Zod v4 validation, **mandatory backend-enforced `visibility` (Locked A8)**, numeric `version` (`typeVersion`, Locked A3), optional `estimateCost` (unused in V1 per Locked A6), and post-V1 async hooks (`[apiOpenArt Clean-Room Design]`):

> **Locked Visibility Rule (A8):** Every node `description` declares **`visibility: "system" | "public"`**. `"system"` nodes are usable **only** by internal workflows and team-authored Composites. The **BACKEND** must reject any user-saved workflow referencing a `"system"` node at **both save time AND run time** (hiding in the UI is never sufficient).

```js
/** @type {INodeDefinition} */
export default {
  // 1. PURE JSON DESCRIPTION — zero functions; serializable metadata exposed via node-catalog tools
  description: {
    name: "ai.llm",                      // Immutable canonical ID: "<namespace>.<action>"
    version: 1,                          // Numeric typeVersion (Locked A3 — protects against future node changes)
    visibility: "public",                // REQUIRED (Locked A8): "system" | "public" — enforced by backend at save & run time
    layer: "base",                       // "base" | "composite" (composites DEFERRED post-V1)
    displayName: "LLM",
    category: "ai",
    icon: "sparkles",
    summary: "Calls #models/tools unified runModel through an injected port.",
    pricingClass: "upper_bound",         // "fixed" | "deterministic" | "upper_bound"
    idempotent: true,
    capabilities: ["ai:llm"],
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Text Output" }],
    credentials: [],                     // DEFERRED post-V1: e.g. [{ slot: "googleDrive", type: "google_oauth2", required: true }]
    properties: [
      { key: "model", displayName: "Model", type: "model_select", modelType: "llm", required: true },
      { key: "systemPrompt", displayName: "System Prompt", type: "string", multiline: true, supportsExpressions: true, required: false },
      { key: "prompt", displayName: "Prompt", type: "string", multiline: true, supportsExpressions: true, required: true },
      { key: "maxTokens", displayName: "Max Tokens", type: "number", default: 1024, min: 1, max: 8192 }
    ]
  },

  // 2. ZOD v4 RUNTIME PARAMS SCHEMA (validated AFTER engine resolves expressions — Locked A10)
  paramsSchema: z.object({
    model: z.string().min(1),
    systemPrompt: z.string().max(32000).optional(),
    prompt: z.string().min(1).max(32000),
    maxTokens: z.number().int().min(1).max(8192).default(1024)
  }),

  // 3. OPTIONAL COST ESTIMATOR (Locked A6: may stay on contract, but V1 does ZERO reserve/settle/ledger)
  async estimateCost({ params, itemCount, ports }) {
    return { pricingClass: "upper_bound", estimatedCredits: 0, maxCredits: 0 };
  },

  // 4. STATELESS EXECUTION — receives plain resolved params (expressions already evaluated by engine)
  async execute(ctx) {
    const res = await ctx.models.runModel({
      modelId: ctx.params.model,
      systemPrompt: ctx.params.systemPrompt,
      prompt: ctx.params.prompt,
      maxTokens: ctx.params.maxTokens,
      userId: ctx.userId,
      timeoutMs: ctx.timeoutMs,
      abortSignal: ctx.signal
    });
    return { kind: "output", outputs: [[{ json: { text: res.text ?? res.content } }]] };
  }

  // 5. DEFERRED (post-V1): optional resume(ctx, externalResult) & reconcile(ctx, externalJobId) for Engine v2 WAIT_EXTERNAL
};
```

### 7.2 `name@version` Registry & Fail-Fast Boot Loader (`[Verified n8n Pattern]` + `[apiOpenArt Clean-Room Design]`)

- **Composite Registry Key:** `NodeRegistry` indexes definitions by **`${name}@${version}`** (e.g., `media.image@1`, `media.image@2`), mirroring n8n's `IVersionedNodeType` + `NodeTypes.getByNameAndVersion(name, version)`.
- **Zero-Breakage Evolution:** Every saved node instance records `{ type: "media.image", typeVersion: 1 }`. Releasing `media.image@2` with changed defaults or ports never breaks existing user workflows pinned to `v1`.
- **Fail-Fast Startup Validation:** At boot, `NodeLoader.loadAll()` validates every registered node's `description` against a strict Zod v4 meta-schema (`NodeDescriptionMetaSchema`: canonical naming, valid capabilities, unique property keys, valid `displayOptions`, pure-JSON serializability round-trip, required `paramsSchema` / `estimateCost` / `execute`), freezes the registry, and aborts startup (`WorkflowBootstrapError`) if any node definition is malformed.

### 7.3 The 3-Layer Node Model (`[apiOpenArt Clean-Room Design]`)

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ LAYER 3: User Workflows (Declarative JSON graphs invoked via tools)        │
│   Contains: Layer 1 Base Nodes (+ Layer 2 Published Composites post-V1)    │
│   Runtime:  Start-time workflow snapshot per run (no workflow versioning)  │
├────────────────────────────────────────────────────────────────────────────┤
│ LAYER 2: Composite Nodes / Skills (Declarative Published Sub-Workflows)    │
│   Contains: Layer 1 Base Nodes ONLY (STRICT ZERO Composite-in-Composite)   │
│   Exposes:  Clean interface.inputs / outputs + inherited capabilities      │
│   Hides:    Internal secret prompts, tuning parameters & inner graph       │
├────────────────────────────────────────────────────────────────────────────┤
│ LAYER 1: Base Nodes (Engineering-Authored Stateless Thin Adapters)         │
│   Lives in: src/systems/<new-system>/internal/nodes/**                     │
│   Calls:    #models/tools, #workspace/tools, encrypted user credentials    │
└────────────────────────────────────────────────────────────────────────────┘
```

#### V1 Active Nodes (Phase 1 — ONLY These Two Real Nodes, Locked A9)

The engine is built and verified first with fake test nodes plus **ONLY these two real Layer 1 Base Nodes** (everything else in the catalog below is **`DEFERRED (post-V1)`**):

| Node | Visibility | Params | Host Port | Output | V1 Limits / Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Text node (`core.text`)** | `"public"` | `text` (string; may contain V1 expressions; usable as system prompt, idea, or any text) | None (pure) | `{ text }` | Max `64 KB` (proposed B8); engine resolves expressions *before* execute |
| **LLM node (`ai.llm`)** | `"public"` | `model`, `systemPrompt`, `prompt`, `maxTokens` | `#models/tools` unified `runModel` via injected port | `{ text }` | Per-node timeout `60 s` (proposed B8); **zero engine retries** — provider/node owns connection retries (Locked A17) |

- **`core.trigger` is optional in V1:** Run inputs (free JSON, proposed B3) are exposed directly as `$trigger`.

#### Full Layer 1 Base Nodes Catalog (V1 vs. `DEFERRED (post-V1)` Future Roadmap)

> **Locked Storage-Agnostic & Future Media Contract (A7 & A18):** The **engine itself** cares only about running the workflow and recording history—it never decides where or whether outputs get saved. Saving to any destination is purely a **node's job**: in Phase 2, Generation nodes (`media.image`, `media.video`) return **ONLY `{ url, mimeType }`** without saving; whenever the workflow wants to save media to a destination, it includes a separate **Save node (`workspace.save_media`)** (which persists via `#workspace/tools` and returns a permanent **`mediaId`**) or any future destination node. Store permanent refs (`mediaId`), never expiring provider URLs. Unsaved intermediate generations never enter the media library.

| Category | Node ID | V1 / Phase Status | Visibility | Capabilities | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Core (V1)** | `core.text` | **V1 Active** | `"public"` | `[]` | Param `text` (expressions allowed) → `{ text }` |
| **AI (V1)** | `ai.llm` | **V1 Active** | `"public"` | `["ai:llm"]` | Params `model`, `systemPrompt`, `prompt`, `maxTokens` → `#models/tools` unified `runModel` port → `{ text }` |
| **AI & Media** | `media.image` | **`DEFERRED` (Phase 2)** | `"public"` | `["ai:image_generate"]` | **Locked A7:** Returns **ONLY `{ url, mimeType }`**; does NOT save to Media library. |
| **AI & Media** | `media.video` | **`DEFERRED` (Phase 2)** | `"public"` | `["ai:video_generate"]` | **Locked A7:** Returns **ONLY `{ url, mimeType }`**; does NOT save to Media library. |
| **Workspace** | `workspace.save_media` | **`DEFERRED` (Phase 2)** | `"public"` | `["workspace:media_write"]` | **Locked A7 (Save node):** Sends `{ url, mimeType }` to `#workspace/tools` → returns permanent **`mediaId`**. |
| **Workspace** | `workspace.resolve_refs` | **`DEFERRED` (post-V1)** | `"system"` / `"public"` | `["workspace:read"]` | Resolves Character/Element/Media context via `#workspace/tools` + `#identity/tools` `assertOwns` |
| **Control Flow** | `core.trigger` | *Optional in V1* | `"public"` | `[]` | Optional in V1 (`$trigger` exposes run inputs directly); webhook/schedule triggers DEFERRED |
| **Control Flow** | `core.set`, `core.condition`, `core.switch`, `core.merge`, `core.loop`, `core.wait` | **`DEFERRED` (post-V1)** | `"public"` | `[]` | Control-flow branching, fan-in merges, bounded loops, and durable timer waits |
| **AI & Media** | `ai.agent` | **`DEFERRED` (post-V1)** | `"public"` | `["ai:llm"]` + tools | Engine v2 `EXECUTE_SUBNODES` tool-calling agent |
| **Automation** | `integration.google_drive`, `integration.notion`, `integration.google_sheets`, `integration.telegram`, `integration.email` | **`DEFERRED` (post-V1)** | `"public"` | `["external:*"]` | First-class OAuth2/API-key credential-slot integrations (D10) |
| **Deferred** | `core.http_request` | **`DEFERRED` (post-V1)** | `"public"` | `["network:http_egress"]` | Excluded from V1; requires full 8-point SSRF blueprint (Section 8.6) |

#### Layer 2 (`DEFERRED (post-V1)`): Composite Nodes / Skills ("Big Nodes") Specification
> [!NOTE]
> **STATUS: DEFERRED (post-V1).** Composites ("big nodes" = workflows built by the team from `visibility: "system"` / Base Nodes and published as one `"public"` node) and composite versioning stay deferred together post-V1. The strict **Base-Nodes-only / zero composite-in-composite** rule (D4) remains locked.

A Composite Node packages a multi-step Base-Node workflow (e.g., `"Product Ad Video v3"`) as a single clean reusable node:

```json
{
  "id": "cmp_product_ad_video",
  "slug": "composite.product-ad-video",
  "version": 3,
  "visibility": "public",
  "ownerUserId": "<uuid-creator>",
  "marginBps": 1500,
  "inheritedCapabilities": ["ai:llm", "ai:image_generate", "ai:video_generate", "external:google_drive_write"],
  "requiredCredentials": [
    { "slot": "deliveryDrive", "type": "google_oauth2", "required": false, "targetNodeId": "n_drive" }
  ],
  "interface": {
    "inputs": [
      { "key": "productImage", "type": "media_ref", "mediaKind": "image", "required": true, "maps": "n_img.params.referenceImage" },
      { "key": "tone", "type": "options", "options": ["fun", "luxury", "minimal"], "default": "luxury", "maps": "n_script.params.tone" }
    ],
    "outputs": [
      { "key": "video", "type": "media_ref", "mediaKind": "video", "from": "n_video.outputs.main[0].mediaRefs[0]" },
      { "key": "caption", "type": "string", "from": "n_script.outputs.main[0].json.caption" }
    ]
  },
  "internalGraph": { "nodes": [], "connections": {} }
}
```

**7-Gate Publish-Time Static Validator (Mandatory Before `published`):**
1. **Strict Base-Only Rule (D4):** Every node in `internalGraph.nodes` MUST resolve in `NodeRegistry` with `description.layer === "base"`. Any composite node inside a composite fails with `400 COMPOSITE_NESTING_FORBIDDEN`.
2. **Zero Embedded Credentials:** No inner node may embed a `credentialId`; credentials bind solely to declared `requiredCredentials[].slot` supplied by the **running user**.
3. **Interface Mapping Type Safety:** Every `interface.inputs[].maps` target node + param path exists and type-checks against the target Base Node's `paramsSchema`; every `interface.outputs[].from` references a valid inner node.
4. **Graph & Loop Safety:** Passes `DirectedGraph` compilation (zero unguarded cycles; total inner nodes `<= 25`; finite loop budgets).
5. **Capability Union Inheritance:** Automatically computes and freezes `inheritedCapabilities = unique(union(innerNode.capabilities))`.
6. **Immutable Versioning:** Published `composite_node_versions(composite_id, version)` rows are read-only forever; updates publish `version + 1`. User workflows pin exact `typeVersion`.
7. **Secret Prompt Encapsulation:** Public catalog endpoints return ONLY `interface`, `inheritedCapabilities`, `requiredCredentials`, and pricing—**never** `internalGraph`. At runtime, the Engine executes the inner graph as a child `workflow_runs` row (`parent_run_id`, `parent_node_run_id`, `is_encapsulated = true`) and redacts inner prompts/intermediate payloads from non-owner API reads!

#### Layer 3: User Workflows & Start-Time Run Snapshots (No Workflow Versioning — Locked A3)
- **No Workflow Versioning (Locked A3):** There is **no `workflow_versions` table, no publish step, and no rollback**. Once workflow storage arrives (Phase 3), a user's edit overwrites the workflow in place (in V1, the workflow JSON is passed directly into `startRun`).
- **Start-Time Run Snapshot:** Every run freezes an in-memory copy (`snapshot`) of the workflow taken at run start so concurrent user edits never affect an in-flight run. Every node keeps a numeric `typeVersion` to protect existing workflows against future node upgrades.
- **Backend Visibility Gate (Locked A8):** User-saved workflows referencing any `visibility: "system"` node are rejected by the backend at **both save time AND run time**.

---

## Section 8: Security, Safe Expressions & Credentials Vault (Ch 3.2 & 4.4)

### 8.1 Zero Server-Side User Code & Safe Recursive-Descent Expression AST (`[apiOpenArt Clean-Room Design]`)

Unlike n8n's JS Task Runners / Code nodes, `apiOpenArt` permanently enforces **D9**: **zero arbitrary JS/Python user code executes on our servers.** No `eval`, no `new Function`, no `vm`, no `vm2`.

Instead, `src/systems/<new-system>/internal/schema/expressionEvaluator.js` implements a tiny, zero-`eval`, audited **recursive-descent AST parser** supporting n8n-familiar syntax:

- **V1 Active Scope (Locked A10):**
  - **Supported Roots ONLY (Locked n8n-Aligned Syntax):**
    - `{{ $trigger.<field> }}` — Run input payload
    - `{{ $json.<field> }}` — Current input item's JSON payload (direct upstream node)
    - `{{ $node["<nodeId>"].json.<field> }}` — Upstream node output (explicit `.json` prevents future collision with non-JSON `WorkflowItem` fields)
  - **Pre-Execution Resolution:** The engine resolves all expressions **before** executing a node so nodes receive plain resolved values.
  - **Type Semantics:** A standalone expression (`"{{ $json.count }}"`) preserves its original type (`number`/`boolean`/`object`/`array`); a mixed template string (`"Prompt: {{ $trigger.idea }}"`) interpolates to a string.
  - **Missing Value Failure:** Any missing/undefined referenced path fails the node immediately with a clear error message naming the unresolved expression.
  - **Save-Time Forward-Reference Ban:** Static validation at save/compile time rejects any `$node["<id>"]` reference pointing to a node that runs later (or does not precede the referencing node).
  - **Prototype-Pollution Immunity & Execution Caps:** Blocks `__proto__`, `constructor`, `prototype`, `__defineGetter__`, `__lookupGetter__` (`Object.prototype.hasOwnProperty.call` only); max expression length `2 KB`, max AST depth `12`, max resolved output `64 KB`, `< 1 ms` runtime, zero user regex (zero ReDoS).

- **`DEFERRED (post-V1)` Expression Extensions** *(preserved for future phases — NOT in V1)*:
  - Additional roots: `$media.<index>.<field>`, `$loop.index` / `$loop.iteration` / `$loop.isLast` / `$loop.lastFeedback`, `$vars.<key>`, `$node["<id>"].first()` / `.all()`.
  - Allowlisted pure pipes (`trim`, `lower`, `upper`, `slice`, `replace`, `truncate`, `length`, `first`, `last`, `join`, `pluck`, `default`, `coalesce`, `toString`, `toNumber`, `jsonStringify`, max pipe chain `8`).

### 8.2 `DEFERRED (post-V1)` — Credentials Vault: AES-256-GCM + HKDF + Tenant-Bound AAD + Key Rotation (`[Verified n8n Pattern]` → `[apiOpenArt Clean-Room Design]`)

> [!NOTE]
> **STATUS: DEFERRED (post-V1).** V1 has no external SaaS integration nodes and no user credentials vault. Sections 8.2–8.4 are preserved intact as the security target for post-V1 Automation Nodes (Google Drive, Notion, Sheets, Telegram, Email).

n8n encrypts credentials at rest using Node's `crypto` (historically `aes-256-cbc`) with a single shared encryption key across `main` and all `workers`. We upgrade directly to **AES-256-GCM authenticated encryption with per-record HKDF keys and tenant-bound AAD** using Node's built-in `node:crypto` (zero external crypto packages):

1. **Key Ring via `envConfig` (Rule R3):** `envConfig.workflowCredentialKeys` holds a versioned master key ring (e.g., version `"1"` and `"2"`, 32-byte keys) plus `envConfig.workflowCredentialActiveKeyVersion`, configured identically across `index.js` and all worker processes.
2. **Per-Write Derived Key (HKDF-SHA256):** Every write generates a fresh cryptographically random **16-byte salt** and **12-byte (96-bit) IV**, deriving a unique 256-bit DEK via `crypto.hkdfSync("sha256", masterKey, salt, "apiOpenArt:wf-cred:v1", 32)`.
3. **Tenant-Bound AAD:** Pass `aad = Buffer.from("${userId}:${credentialId}:${providerType}:${keyVersion}", "utf8")` to `cipher.setAAD(aad)` and `decipher.setAAD(aad)`. Even if an attacker or SQL bug copies User A's ciphertext row into User B's account, GCM tag authentication fails immediately!
4. **Stored Wire Format (`workflow_credentials.encrypted_payload`):**
   ```json
   {
     "alg": "aes-256-gcm",
     "kv": 2,
     "salt": "<base64-16B>",
     "iv": "<base64-12B>",
     "tag": "<base64-16B>",
     "ct": "<base64-ciphertext>"
   }
   ```
5. **Zero-Downtime Key Rotation:** Add key version `N+1` to `envConfig`, switch active version to `N+1`, continue decrypting old rows by inspecting `payload.kv`, re-encrypt rows `WHERE key_version < N+1` in a background batch script, then retire version `N`.

### 8.3 `DEFERRED (post-V1)` — OAuth2 PKCE Connect Flow & Concurrency-Safe Distributed Refresh Lock

1. **Authorization Flow (`GET /v1/<credentials>/oauth/:provider/start` → `callback`):** Generate PKCE `code_verifier`/`code_challenge` + single-use signed state nonce bound to `userId` (10-min TTL in Redis/DB) defeating CSRF/login-CSRF. Exchange code server-side, encrypt `{ accessToken, refreshToken, tokenType, scope }` with AES-256-GCM + AAD, store non-sensitive metadata (`expires_at`, `provider_account_id`, `scopes`, `status = 'active'`).
2. **Distributed-Lock Automatic Refresh (Preventing Rotating-Token Races):**
   - If 3 parallel runs hit an expired OAuth access token simultaneously and all 3 call the provider's refresh endpoint with a rotating refresh token, Workers 2 & 3 send a revoked token and **permanently break the user's connection**.
   - **Solution:**
     1. Trigger proactive refresh when `expires_at <= now() + 120s`.
     2. Acquire Redis lock `SET lock:cred:refresh:${credentialId} ${workerId} NX PX 15000`.
     3. **Double-Check After Lock:** Re-read `workflow_credentials` from Postgres—if another worker already refreshed (`expires_at > now() + 120s`), decrypt and return immediately.
     4. Otherwise refresh with provider, re-encrypt, save with optimistic `updated_at` check, release lock.
     5. On provider `invalid_grant`, set `status = 'needs_reauth'` and throw non-retryable `AUTH_CREDENTIAL`.

### 8.4 `DEFERRED (post-V1)` — Run-Scoped Ownership & Ephemeral Secret Scrubber

- **Strict Tenant Scoping:** `ctx.getCredential(slotName)` queries `SELECT ... FROM public.workflow_credentials WHERE id = $1 AND user_id = $2 AND status = 'active'` using `run.user_id` exclusively—even inside third-party public Composites.
- **Secret Scrubber (`src/systems/<new-system>/internal/crypto/secretScrubber.js`):** Every decrypted secret issued during a run registers in an ephemeral, run-scoped `Set<string>` inside `JobExecutionContext` (cleared in `finally`). Before persisting `workflow_node_runs.output_data`, `workflow_runs.run_state`, Pino logs, or HTTP error responses, the Scrubber replaces exact secret matches (`length >= 8`) and known sensitive headers/keys (`authorization`, `access_token`, `refresh_token`, `api_key`, `x-api-key`, `cookie`) with `"[REDACTED]"`.

### 8.5 Capabilities & Safety Limits (V1 Engine Limits vs. `DEFERRED (post-V1)` Tier Matrix)

- **V1 Active Engine Safety Limits (Proposed B8; Locked A16):** Max run duration `30 min`, max `50` nodes per workflow, Text node max `64 KB`, LLM per-node timeout `60 s`, and worker/process concurrency (`3–6` parallel runs). **Per-user caps, rate limits, and user abuse quotas stay strictly outside the engine (Locked A16).**
- **`DEFERRED (post-V1)` Multi-Tier Quota Matrix & Capabilities Consent:** Base Nodes declare capabilities; Composites inherit `union(innerNodes.capabilities)`.

| Quota Dimension | Free Tier | Pro Tier | Hard System Ceiling | Enforcement Point |
| :--- | :--- | :--- | :--- | :--- |
| Max nodes per workflow | 15 | 60 | 100 | Save + Compile time |
| Max inner nodes per Composite | — | 25 | 25 | Composite publish validator |
| Max loop iterations (`core.loop` / back-edge) | 5 | 20 | 50 *(AI media capped at 10)* | Compile + Runtime |
| Max total executed steps per run | 50 | 200 | 500 | `WorkflowExecutor` dispatch loop |
| Max concurrent `admitted`/`queued`/`running` runs/user | 2 | 5 | 15 | Manager Admission Gate (`pg_advisory_xact_lock`) |
| Max concurrent `waiting` runs/user | 5 | 15 | 50 | Manager Admission Gate |
| Max run triggers per minute per user | 10/min | 60/min | 120/min | `#identity/tools` `rateLimit` (`RATE_LIMIT_POLICIES`) |
| Max single item JSON size | 64 KB | 256 KB | 512 KB | Node output sanitizer |
| Max async wait duration | 15 min | 30 min | 24 hours | `workflow_wait_tokens.expires_at` |
| Max run wall-clock TTL | 30 min | 2 hours | 24 hours | `workflow_runs.expires_at` + Watchdog |
| Max estimated credit hold per run | 200 cr | 2,000 cr | 10,000 cr | Pre-run `estimateCost` gate |

### 8.6 Deferred `core.http_request` Node — 8-Point SSRF Defense-in-Depth Blueprint

Explicitly **excluded from V1**. Before shipping in any future phase, ALL 8 controls are mandatory:
1. **Protocol Allowlist:** `https:` ONLY (reject `http:`, `file:`, `gopher:`, `ftp:`, `data:`).
2. **Pinned-IP DNS Lookup (Anti-DNS-Rebinding):** Resolve via `dns.lookup({ all: true })`, validate every returned IPv4/IPv6, and pin the validated IP directly onto the TCP socket (never re-resolve at connect time).
3. **Default-Deny CIDR Blocklist:** Block `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` (cloud IMDS), `100.64.0.0/10` (CGNAT), `0.0.0.0/8`, `::1`, `fc00::/7`, `fe80::/10`, and IPv4-mapped IPv6 `::ffff:0:0/96`.
4. **Manual Redirect Re-Validation:** `redirect: "manual"`; re-run protocol + DNS + CIDR validation on every `3xx` `Location` header (max 3 hops).
5. **Isolated Egress Proxy:** Route traffic through a zero-internal-route egress proxy isolated from Postgres, Redis, and cloud metadata IPs.
6. **Strict Resource Caps:** Connect timeout `5s`, total timeout `15s`, max request `1 MB`, max response `2 MB` (streamed byte counter aborting early).
7. **Header Sanitization:** Strip hop-by-hop headers and prevent overriding internal auth/tracing headers outside an owned Credential slot.
8. **Audit Logging:** Log host, resolved IP, status code, and byte counts (never auth headers or bodies).

---

## Section 9: PostgreSQL Schema — V1 History-Only Table & Multi-Tenant Isolation (Unit 3)

### 9.1 Five Runtime & Data Isolation Invariants

1. **Tenant-Scoped History Rows:** Every write/read in `RunHistoryService` carries explicit `(runId, userId)`; Postgres `public.workflow_runs` ties `user_id` directly to `auth.users(id)` with `service_role`-only RLS lock.
2. **Zero Shared Mutable Engine Globals:** One singleton `WorkflowManager`; one fresh `WorkflowExecutor` instance per run holding temporary state in RAM (Phase 1) or TTL-bound Redis hash (Phase 3+).
3. **Stateless Node Singletons:** Every registered node in `NodeRegistry` is shared concurrently across runs—zero mutable state stored on `this` or module scope.
4. **Clean Run Cleanup:** Any temporary per-run resources are unconditionally disposed in `finally`; Redis run-state keys (Phase 3+) carry `EXPIRE` TTL.
5. **Start-Time Run Snapshot:** Every run freezes a copy (`snapshot`) of the workflow at start so mid-run user edits never affect an active run (no workflow versioning needed — Locked A3).
   - **Mandatory V1 Public-Seam Acceptance Test ("Cat vs. Car" Isolation Test):** Execute Run A (`{ subject: "cat" }`) and Run B (`{ subject: "car" }`) concurrently on the same engine instance and assert zero cross-leakage across intermediate values, history records, and final outputs.

### 9.2 Verified `apiOpenArt` Postgres 17.6 Conventions & V1 History-Only Rule (`[Code-Verified Repo Fact]` + Locked A2 / A3 / A12)

- **Clean Namespace Confirmed:** None of the workflow tables exist in `apiOpenArt`'s current 15 live tables (`media`, `project`, `folders`, `assets`, `asset_media`, `characters`, `character_media`, `elements`, `element_media`, `generations`, `wallets`, `transactions`, `usage_events`, `credit_packages`, `failed_wallet_operations`).
- **V1 Single-Table History Scope (Locked A2):** Postgres is **history only** in V1—**1 table (`public.workflow_runs`)** owned exclusively by `src/systems/<new-system>/internal/db/` (`Rule R5`/`R12`) and accessed solely through `src/systems/<new-system>/internal/services/RunHistoryService.js` (`@owns`, `Rule R9`).
  - **`workflow_node_runs` REMOVED from V1:** Per-node status, cost, error, and timestamps are folded into `public.workflow_runs.node_summaries` (JSONB). **No prompts or raw payloads are stored.**
  - **`workflow_versions` PERMANENTLY REMOVED (Locked A3):** User edits overwrite in place; no rollback, no publish step.
  - **Retention (Locked A12):** No automatic deletion in V1, but every row carries `created_at`. Future periodic cleanup (`RunHistoryService.deleteOldRuns`) MUST **never** delete runs still `running` (or `waiting`).
- **Verified Migration Conventions:**
  - Filename: `supabase/migrations/YYYYMMDDHHMMSS_<descriptive_snake_case>.sql`, wrapped in `BEGIN; ... NOTIFY pgrst, 'reload schema'; COMMIT;` with idempotent `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` / `DROP POLICY IF EXISTS`.
  - Primary keys: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`; tenant FK: `user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE`; reuse `public.update_updated_at_column()`.
  - Prefer `TEXT NOT NULL CHECK (status IN (...))` over Postgres custom ENUMs; guard JSONB with `CHECK (jsonb_typeof(col) = 'object' | 'array')`.
  - Keyset pagination index matching `#shared` `parsePaginationParams` (`mode: "timestamp"`): `(user_id, created_at DESC, id DESC)`.

### 9.3 V1 Active Production SQL DDL — Single History Table (`public.flow_runs`)

```sql
BEGIN;

-- ============================================================================
-- V1 ONLY TABLE: FLOW_RUNS (History Only — No Prompts / No Payloads)
-- Accessed via src/systems/flow-engine/internal/services/RunHistoryService.js
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.flow_runs (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  flow_id                 UUID NULL, -- nullable in V1 (Flow JSON passed directly to startRun)
  client_idempotency_key  TEXT NULL, -- cheap-now idempotency key on startRun
  status                  TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  total_cost_credits      NUMERIC(12, 4) NOT NULL DEFAULT 0 CHECK (total_cost_credits >= 0),

  -- Final output stores compact terminal output (capped at 64 KB for V1 Text/LLM; future media stores mediaIds — NEVER expiring provider URLs)
  final_output            JSONB NULL,
  -- Per-node summary map: { nodeId: { status, cost, error, startedAt, finishedAt } } — NEVER stores $trigger inputs, prompts, or intermediate payloads!
  node_summaries          JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(node_summaries) = 'object'),
  error_summary           JSONB NULL,

  started_at              TIMESTAMPTZ NULL,
  finished_at             TIMESTAMPTZ NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(), -- retention anchor (Locked A12)
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_flow_runs_client_idem
  ON public.flow_runs (user_id, client_idempotency_key)
  WHERE client_idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_flow_runs_user_cursor
  ON public.flow_runs (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_flow_runs_stuck_running
  ON public.flow_runs (started_at ASC)
  WHERE status = 'running';

DROP TRIGGER IF EXISTS trg_flow_runs_updated_at ON public.flow_runs;
CREATE TRIGGER trg_flow_runs_updated_at
  BEFORE UPDATE ON public.flow_runs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Mandatory Stage 1 RLS Lock (Rule R6 / apiOpenArt convention)
ALTER TABLE public.flow_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role can manage flow_runs" ON public.flow_runs;
CREATE POLICY "Service role can manage flow_runs"
  ON public.flow_runs
  AS PERMISSIVE FOR ALL TO service_role
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.flow_runs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.flow_runs TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
```

### 9.4 `DEFERRED (post-V1)` — Future Reference Tables DDL

> [!NOTE]
> **STATUS: DEFERRED (post-V1).** None of the tables below are created in V1. `workflows` arrives with Phase 3 (API + storage, **overwrite on edit — `workflow_versions` permanently removed per Locked A3**); `composite_nodes` / `composite_node_versions`, `workflow_credentials`, `workflow_wait_tokens`, `workflow_events_outbox`, and optional normalized `workflow_node_runs` are preserved strictly as post-V1 future reference.

```sql
BEGIN;

-- ============================================================================
-- [DEFERRED — Phase 3] WORKFLOWS (Overwrite-on-Edit; NO workflow_versions per Locked A3)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.workflows (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id          UUID NULL, -- logical ref validated via #workspace/tools & #identity/tools
  name                TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
  description         TEXT NOT NULL DEFAULT '',
  graph_json          JSONB NOT NULL DEFAULT '{"schemaVersion":1,"nodes":[],"connections":{}}'::jsonb
                        CHECK (jsonb_typeof(graph_json) = 'object'),
  capabilities        TEXT[] NOT NULL DEFAULT '{}',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at          TIMESTAMPTZ NULL,
  UNIQUE (id, user_id) -- enables tenant-safe composite FKs from child tables
);

CREATE INDEX IF NOT EXISTS idx_workflows_user_cursor
  ON public.workflows (user_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_workflows_user_updated
  ON public.workflows (user_id, updated_at DESC)
  WHERE deleted_at IS NULL;

-- ============================================================================
-- [DEFERRED — post-V1] COMPOSITE_NODES (Layer 2 "Big Nodes" — Header & Visibility)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.composite_nodes (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  slug                TEXT NOT NULL UNIQUE CHECK (slug ~ '^composite\.[a-z0-9][a-z0-9-]{2,62}$'),
  display_name        TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
  description         TEXT NOT NULL DEFAULT '',
  category            TEXT NOT NULL DEFAULT 'general',
  visibility          TEXT NOT NULL DEFAULT 'private'
                        CHECK (visibility IN ('private', 'unlisted', 'public')),
  latest_version      INTEGER NOT NULL DEFAULT 0 CHECK (latest_version >= 0),
  published_version   INTEGER NULL CHECK (published_version IS NULL OR published_version >= 1),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at          TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_composite_nodes_public
  ON public.composite_nodes (visibility, category, updated_at DESC)
  WHERE deleted_at IS NULL AND published_version IS NOT NULL;

-- ============================================================================
-- [DEFERRED — post-V1] COMPOSITE_NODE_VERSIONS (Immutable Layer 2 Snapshots — Base Nodes ONLY)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.composite_node_versions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  composite_id            UUID NOT NULL REFERENCES public.composite_nodes (id) ON DELETE CASCADE,
  version                 INTEGER NOT NULL CHECK (version >= 1),
  interface_json          JSONB NOT NULL CHECK (jsonb_typeof(interface_json) = 'object'),
  internal_graph_json     JSONB NOT NULL CHECK (jsonb_typeof(internal_graph_json) = 'object'),
  required_credentials    JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(required_credentials) = 'array'),
  inherited_capabilities  TEXT[] NOT NULL DEFAULT '{}',
  margin_bps              INTEGER NOT NULL DEFAULT 0 CHECK (margin_bps BETWEEN 0 AND 10000),
  published_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (composite_id, version)
);

-- ============================================================================
-- [DEFERRED — post-V1] WORKFLOW_RUNS Extended Columns (Durable State, Billing, Sub-Runs)
-- ============================================================================
-- When durable wait/resume, composites, fair dispatcher, or billing exit deferral,
-- extend public.workflow_runs with: parent_run_id, parent_node_run_id, is_encapsulated,
-- trigger_type, billing_mode, credit_reservation_ref, estimated/reserved/actual_cost_credits,
-- settlement_status, execution_snapshot, pricing_snapshot, run_state, worker_id, lease_token,
-- heartbeat_at, expires_at, and expanded status CHECK.

-- ============================================================================
-- [DEFERRED — post-V1] WORKFLOW_NODE_RUNS (Removed from V1 — Folded into node_summaries JSONB)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.workflow_node_runs (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id                  UUID NOT NULL,
  user_id                 UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  node_id                 TEXT NOT NULL,
  node_type               TEXT NOT NULL,
  node_version            INTEGER NOT NULL,
  run_index               INTEGER NOT NULL DEFAULT 0 CHECK (run_index >= 0),
  attempt_group           INTEGER NOT NULL DEFAULT 1 CHECK (attempt_group >= 1),
  attempt_count           INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  status                  TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'running', 'waiting_external', 'retrying', 'succeeded', 'failed', 'skipped', 'canceled')),
  idempotency_key         TEXT NOT NULL UNIQUE,
  external_provider       TEXT NULL,
  external_job_id         TEXT NULL,
  intent_written_at       TIMESTAMPTZ NULL,
  estimated_cost_credits  NUMERIC(12, 4) NOT NULL DEFAULT 0 CHECK (estimated_cost_credits >= 0),
  actual_cost_credits     NUMERIC(12, 4) NOT NULL DEFAULT 0 CHECK (actual_cost_credits >= 0),
  usage_metadata          JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(usage_metadata) = 'object'),
  input_summary           JSONB NULL,
  output_data             JSONB NULL,
  error_data              JSONB NULL,
  started_at              TIMESTAMPTZ NULL,
  finished_at             TIMESTAMPTZ NULL,
  duration_ms             INTEGER NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, node_id, run_index),
  FOREIGN KEY (run_id, user_id)
    REFERENCES public.workflow_runs (id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_node_runs_run_order
  ON public.workflow_node_runs (run_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_node_runs_external_job
  ON public.workflow_node_runs (external_provider, external_job_id)
  WHERE external_job_id IS NOT NULL;

-- ============================================================================
-- [DEFERRED — post-V1] WORKFLOW_CREDENTIALS (AES-256-GCM + HKDF + Tenant-Bound AAD Vault)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.workflow_credentials (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider_type           TEXT NOT NULL
                            CHECK (provider_type IN ('google_oauth2', 'notion_oauth2', 'telegram_bot', 'smtp_email', 'resend_api_key')),
  label                   TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
  provider_account_id     TEXT NULL,
  scopes                  TEXT[] NOT NULL DEFAULT '{}',
  key_version             INTEGER NOT NULL CHECK (key_version >= 1),
  encrypted_payload       JSONB NOT NULL CHECK (jsonb_typeof(encrypted_payload) = 'object'),
  expires_at              TIMESTAMPTZ NULL,
  status                  TEXT NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'needs_reauth', 'revoked')),
  last_used_at            TIMESTAMPTZ NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_credentials_user_provider
  ON public.workflow_credentials (user_id, provider_type)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_credentials_key_rotation
  ON public.workflow_credentials (key_version)
  WHERE status <> 'revoked';

-- ============================================================================
-- [DEFERRED — post-V1] WORKFLOW_WAIT_TOKENS (Durable Async Suspension — Webhook & Poller CAS)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.workflow_wait_tokens (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id                  UUID NOT NULL,
  user_id                 UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  node_run_id             UUID NOT NULL REFERENCES public.workflow_node_runs (id) ON DELETE CASCADE,
  wait_kind               TEXT NOT NULL CHECK (wait_kind IN ('external_job', 'timer', 'webhook', 'human_approval')),
  token_hash              TEXT NOT NULL UNIQUE,
  external_provider       TEXT NULL,
  external_job_id         TEXT NULL,
  status                  TEXT NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'consumed', 'expired', 'canceled')),
  resume_at               TIMESTAMPTZ NULL,
  next_poll_at            TIMESTAMPTZ NULL,
  poll_attempts           INTEGER NOT NULL DEFAULT 0 CHECK (poll_attempts >= 0),
  expires_at              TIMESTAMPTZ NOT NULL,
  external_payload        JSONB NULL,
  consumed_at             TIMESTAMPTZ NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (run_id, user_id)
    REFERENCES public.workflow_runs (id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_wait_tokens_due_poll
  ON public.workflow_wait_tokens (next_poll_at ASC)
  WHERE status = 'active' AND next_poll_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wait_tokens_due_timer
  ON public.workflow_wait_tokens (resume_at ASC)
  WHERE status = 'active' AND resume_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wait_tokens_expiry
  ON public.workflow_wait_tokens (expires_at ASC)
  WHERE status = 'active';

-- ============================================================================
-- [DEFERRED — post-V1] WORKFLOW_EVENTS_OUTBOX (Transactional Outbox for Cross-System Choreography)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.workflow_events_outbox (
  id                      BIGSERIAL PRIMARY KEY,
  event_type              TEXT NOT NULL,
  run_id                  UUID NOT NULL,
  user_id                 UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  payload                 JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  published_at            TIMESTAMPTZ NULL,
  attempts                INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error              TEXT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workflow_outbox_unpublished
  ON public.workflow_events_outbox (id ASC)
  WHERE published_at IS NULL;

-- ============================================================================
-- MANDATORY STAGE 1 RLS LOCK & RULE R6 HARDENING TEMPLATES (Apply to EVERY table & RPC)
-- ============================================================================
-- ALTER TABLE public.<table_name> ENABLE ROW LEVEL SECURITY;
-- DROP POLICY IF EXISTS "Service role can manage <table_name>" ON public.<table_name>;
-- CREATE POLICY "Service role can manage <table_name>"
--   ON public.<table_name> AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
-- REVOKE ALL ON TABLE public.<table_name> FROM PUBLIC, anon, authenticated;
-- GRANT ALL ON TABLE public.<table_name> TO service_role;
--
-- CREATE OR REPLACE FUNCTION public.<rpc_name>(...) RETURNS ...
-- LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$ ... $$;
-- REVOKE ALL ON FUNCTION public.<rpc_name>(...) FROM PUBLIC, anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.<rpc_name>(...) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
```

---

## Section 10: `DEFERRED (post-V1)` — Two-Phase Credits & Financial Safety (`#billing/tools` + `#models/tools`)

> [!NOTE]
> **STATUS: FUTURE DESIGN — DEFERRED (post-V1) (Locked A6).** System 3 (`billing`) is dormant per `ADR-0018` and **NOT part of V1**. The node contract may retain an optional `estimateCost`, but V1 executes **zero** reserve, settle, rollback, or ledger logic. Sections 10.1–10.3 below are preserved intact as future monetization reference.

### 10.1 ADR-0018 Dormant vs. Enforced `BillingPort` Integration (`[Code-Verified Repo Fact]` + `[apiOpenArt Clean-Room Design]`)

Per `docs/adr/0018-v1-domain-consolidation-and-dormant-billing.md` (`ADR-0018`), System 3 (`billing`) is intentionally unwired from runtime while core domain architecture is consolidated. Therefore, the new 7th system MUST remain **billing-agnostic at runtime** (no forced static runtime dependency on `#billing/tools`, no credit fields forced into active `/v1` API responses until monetization activates) while keeping clean financial metering hooks behind an injected `BillingPort` configured at `src/container.js`:

- **Mode 1 — Dormant Shadow Metering (`NoopBillingPort`, active under ADR-0018):**
  - `workflow_runs.billing_mode = 'dormant'`, `settlement_status = 'none'`.
  - Nodes STILL execute `estimateCost` via `#models/tools` and record `estimated_cost_credits` and `actual_cost_credits` onto `workflow_runs` and `workflow_node_runs`—giving zero-risk shadow billing telemetry and catching pricing regressions early!
- **Mode 2 — Enforced Billing (`BillingToolsAdapter`, when Billing exits dormancy):**
  - `src/container.js` injects an adapter calling **ONLY verified `#billing/tools` functions** (backed exclusively by System 3's live tables `public.wallets`, `public.transactions`, `public.usage_events`, `public.credit_packages`, and `public.failed_wallet_operations`—never queried directly from the workflow system per Rule R5):
    - `getCreditBalance({ userId })` — optional pre-flight UI preview.
    - `reserveCredits({ userId, amount: maxCredits, referenceId: "wf_run:" + runId, metadata })` — atomically verifies `public.wallets.balance >= maxCredits` and inserts a `PENDING` `DEBIT` row in `public.transactions` (`expires_at` default 600s, `reference_id UNIQUE`).
    - `extendHold({ referenceId: "wf_run:" + runId }, 300)` — invoked by `WaitPoller` / worker heartbeat during long async waits so `runReservationReaper` (`expire_stale_holds`) never expires an active run's hold.
    - `settleCredits({ referenceId: "wf_run:" + runId })` — commits the `PENDING` row in `public.transactions` (`PENDING → COMPLETED`).
    - `rollbackCredits({ referenceId: "wf_run:" + runId })` — atomically refunds `public.wallets.balance` (`PENDING → FAILED`) when zero billable nodes succeeded.
  - **Verified Partial Settlement Gap (`[Code-Verified Repo Fact]`):** Today, `#billing/tools` `settleCredits` (`commit_transaction` RPC) settles the exact held `amount` on the `PENDING` row in `public.transactions`. Because multi-node workflows and `upper_bound` LLM nodes frequently consume **less** than `reserved_cost_credits` (especially on partial failure), enabling enforced workflow billing requires a small, additive partial-settlement RPC/tool on `#billing/tools` (e.g., settling `actualAmount <= reservedAmount` and atomically refunding `reservedAmount - actualAmount` in one Postgres transaction). Tracked in Section 13.2!

### 10.2 The 3 Node Pricing Classes, Composite Margin & Pinned Pricing Snapshot

Every node delegates price lookup and USD-to-credit margin conversion exclusively to `#models/tools` `calculateCost(...)` (never hardcoding provider dollar rates inside nodes):

1. **Class A — Fixed / Zero (`pricingClass: "fixed"`):** Control flow (`core.*`), Workspace storage (`workspace.*`), Automation (`integration.*`). `estimatedCredits === maxCredits === actualCredits` (typically `0`).
2. **Class B — Deterministic Param-Based (`pricingClass: "deterministic"`):** `media.image` (`numImages`, resolution/quality) and `media.video` (`duration`, resolution). Exact cost computed pre-run via `#models/tools` `calculateCost`. If a parameter uses a runtime expression (`{{ $json.duration }}`), `estimateCost` uses the parameter schema's declared upper bound (`max`) as `maxCredits`.
3. **Class C — Upper-Bound Variable (`pricingClass: "upper_bound"`):** `ai.llm` and `ai.agent` (exact token usage unknown pre-run). `maxCredits` derives from `maxTokens` + input cap + `maxToolRounds`. Post-execution, actual usage settles from reported token counts and unused headroom refunds automatically.
4. **Layer 2 Composite Pricing:** Sums `innerNode.estimateCost` across all inner Base Nodes (factoring bounded loop `maxIterations`), applies `margin_bps` (`total * (1 + margin_bps / 10000)`), and freezes the full rate card into `workflow_runs.pricing_snapshot` so mid-run catalog price changes never alter an active run's math.

### 10.3 Worked Partial-Failure Settlement Ledger Trace

Consider a 4-node workflow where User A starts with **`200` credits** (under enforced billing):
- `n1` (`ai.llm`, upper-bound `15` cr, actual `5` cr) → **Succeeded**
- `n2` (`media.image`, deterministic `30` cr, actual `30` cr) → **Succeeded**
- `n3` (`media.video`, deterministic `75` cr) → **Failed** (provider rejected prompt; no billable output)
- `n4` (`integration.google_drive`, fixed `0` cr) → **Skipped / Never started**

**Exact Financial Trace:**
1. **Pre-Run Intake (`t=0`):** Sum `maxCredits = 15 + 30 + 75 + 0 = 120` cr. Atomic `reserveCredits` verifies `balance (200) >= 120` and inserts a `PENDING` `DEBIT` row in `public.transactions` (`reference_id = "wf_run:<runId>"`, `amount = 120`), leaving `80` cr available. `pricing_snapshot` frozen on `workflow_runs`.
2. **After `n1` succeeds:** Persist `actual_cost_credits = 5` on `workflow_node_runs(run_id, 'n1', 0)` (anchored by unique `idempotency_key`).
3. **After `n2` succeeds:** Persist `actual_cost_credits = 30` on `workflow_node_runs(run_id, 'n2', 0)`.
4. **After `n3` fails before producing output:** `actual_cost_credits = 0`. Run halts (`stopWorkflow`). `n4` never executes (`0` cr).
5. **End-of-Run Settlement:**
   - Sum `actual_cost_credits` strictly over `status = 'succeeded'` node runs (plus any node confirmed billable by provider reconciliation): `5 + 30 = 35` cr.
   - Settle `35` cr from hold `wf_run:<runId>` and refund `120 - 35 = 85` cr back to `public.wallets.balance`.
   - Final wallet balance: `200 - 35 = 165` cr. Every movement is an immutable ledger row—never a raw overwritten balance.
6. **Zero-Cost Failure Fast Path:** If `n1` fails before any billable node succeeds (`sum(actual_cost_credits) === 0`), invoke `rollbackCredits("wf_run:<runId>")` immediately returning all `120` cr.

---

## Section 11: Canonical Workflow Document v1 JSON & Public Tools Interface (`#<new-system>/tools`)

> **Engine-Only Boundary (Locked A14 & A15):** Zero frontend/canvas scope and zero HTTP request handling inside the engine. The engine defines its own pure execution JSON contract and exposes **`public/tools.js` (`#<new-system>/tools`)** as its sole public gateway so external backend callers (future HTTP routes, workers, CLI, or peer systems) interact with it through pure DTO tools.

### 11.1 Canonical Workflow Document v1 JSON (Execution-Only — `[apiOpenArt Clean-Room Design]`)

Pure execution contract containing `schemaVersion`, `settings`, `nodes` (with numeric `typeVersion`), and source-indexed `connections`—**zero UI/layout metadata**:

```json
{
  "schemaVersion": 1,
  "settings": {
    "timeoutSeconds": 1800
  },
  "nodes": [
    {
      "id": "n_idea",
      "type": "core.text",
      "typeVersion": 1,
      "params": {
        "text": "Write a concise tagline for: {{ $trigger.product }}"
      }
    },
    {
      "id": "n_copywriter",
      "type": "ai.llm",
      "typeVersion": 1,
      "params": {
        "model": "gemini-2.5-flash",
        "systemPrompt": "You are a crisp product copywriter.",
        "prompt": "{{ $node[\"n_idea\"].json.text }}",
        "maxTokens": 256
      }
    }
  ],
  "connections": {
    "n_idea": {
      "main": [
        [ { "node": "n_copywriter", "type": "main", "index": 0 } ]
      ]
    }
  }
}
```

### 11.2 Public Tools Interface (`src/systems/<new-system>/public/tools.js` → `#<new-system>/tools`)

The engine owns **zero Express routers, zero `public/api.js`, and zero HTTP controllers**. External backend callers consume the engine exclusively through these DTO tools:

| Tool Group | Phase / Status | Public Tools Exported on `#flow-engine/tools` | Caller Contract & Invariants |
| :--- | :--- | :--- | :--- |
| **V1 Engine Execution & Worker** | **V1 (Active)** | `createFlowEngineSystem(ports)`, `startRun({ userId, flow, input, idempotencyKey, allowSystemNodes })`, `getStatus({ userId, runId })`, `startFlowWorker(opts?)`, `stopFlowWorker()` | Validates flow (acyclic max-1-in-edge DAG, rejects `visibility: "system"` nodes unless `allowSystemNodes: true`, rejects forward expression refs), deduplicates duplicate `(userId, idempotencyKey)` by returning existing `{ runId, status }`, snapshots flow at start, enqueues to BullMQ `flow-runs`, executes sequentially (**fail-fast, zero engine retries, zero per-user caps inside engine**), writes history via write-only `history` port. `getStatus` checks Redis `ActiveRunsStore` first and falls back to `RunHistoryService.getRun` after completion/expiry. Root `worker.js` stays untouched until production enablement. **`cancel` is DEFERRED post-V1**. | <!-- no-check -->
| **History Read & Retention** | **V1 (Active)** | `listRuns({ userId, cursor, limit })`, `getRun({ userId, runId })`, `deleteOldRuns({ olderThan })` | Backed by isolated `RunHistoryService` read/cleanup face; **never** called by `FlowExecutor`. `deleteOldRuns` never deletes runs still `running`/`waiting`. |
| **Node Catalog & Validation** | **Follow-up** | `listPublicNodeTypes()`, `validateFlow({ flow, allowSystemNodes })` | `listPublicNodeTypes()` filters strictly to `visibility: "public"`. `validateFlow()` enforces `visibility: "system"` rejection for user callers. |
| **Flow Storage (Overwrite on Edit)** | **Follow-up** | `saveFlow({ userId, flowId?, flow })`, `getFlow({ userId, flowId })`, `listFlows({ userId, cursor, limit })`, `deleteFlow({ userId, flowId })` | Isolated `FlowStoreService` over single `public.flows` table; edits overwrite in place (**no `workflow_versions`, no `publish` tool** — Locked A3). |
| **Post-V1 Tools** | **`DEFERRED (post-V1)`** | `cancelRun`, `runPartialFlow`, composite publish/query tools, credential vault tools, `resumeWaitToken` | Preserved for post-V1 backend phases; never exposed in V1. |

> **External Caller Responsibility:** If a separate HTTP API layer or another Business System later exposes REST endpoints that call `#<new-system>/tools`, that caller owns its own Express router, `#identity/tools` `requireAuth`/`assertOwns`, `v1OpenApiRoutes` (`npm run openapi`), and `TEST R4-GENERIC` foreign-404 tests—keeping the engine itself 100% transport-agnostic.

---

## Section 12: Zero-Disruption Coexistence & `DEFERRED (post-V1)` Strangler Cutover Strategy

> [!NOTE]
> **STATUS:** Zero-touch coexistence (12.1) is **active from Day 1** (legacy `src/systems/workflow-engine/` stays untouched). Strangler cutover (12.2) and legacy retirement (12.3) are **`DEFERRED (post-V1)`** until generation nodes, Save node, and safety-filter parity are live and soaked.

### 12.1 Phase A — Zero-Touch Coexistence (Active from V1)
- The brand-new 7th Business System lives completely inside `src/systems/<new-system>/` with its sole `#<new-system>/tools` alias in `package.json#imports` (zero `public/api.js` inside the engine) and its own `public.workflow_runs` history table.
- Legacy System 6 (`src/systems/workflow-engine/`), Rule `R18`, `src/systems/generation/`, and all live `POST /v1/generations` operations remain **100% untouched** with zero regression risk.

### 12.2 Phase B — Exact 4-File Strangler Cutover Seam in `generation` (`[Code-Verified Repo Fact]`)
When the new 7th system is production-proven and the team decides to consolidate `POST /v1/generations` onto the new engine, `generation`'s coupling to legacy `#workflow-engine/tools` is isolated to **only 4 files**:
1. `src/container.js` — adapter wiring (`configureWorkflowAdapters`).
2. `src/systems/generation/internal/services/GenerationV1Service.js` — dry-run `verifyInput(...)` + mapping 12 operations onto 7 built-in V3 workflows + 7 inline `SPECIALIZED_V3_BLUEPRINTS`. <!-- no-check -->
3. `src/systems/generation/internal/services/WorkflowDispatchService.js` — intake `verifyInput(...)` + BullMQ `workflow-jobs` enqueue. <!-- no-check -->
4. `src/systems/generation/internal/workers/useCaseWorker.js` — `createWorkflowEngine()` + `engine.runWorkflow(...)` + `createGenerationFailureHandler`. <!-- no-check -->

**Clean Strangler Mapping:**
- Each of the 7 built-in V3 workflows (`image-generation-v3`, `image-edit-v3`, `image-angles-v3`, `image-relight-v3`, `image-remove-background-v3`, `video-generation-v3`, `character-sheet-v3`) and 7 inline specialized blueprints (`image-upscale-v3`, `video-upscale-v3`, `motion-control-v3`, `image-layers-v3`, `ads-studio-v3`, `cinema-studio-v3`, `video-edit-v3`) maps cleanly onto a system-published **Layer 2 Composite Node** (or built-in Layer 1 workflow template) inside the new 7th system.
- A thin compatibility adapter behind an `envConfig` feature flag (e.g., `GENERATION_ENGINE_MODE=legacy|shadow|next`) allows per-operation gradual rollout without changing a single byte of `/v1/generations` client contracts.

### 12.3 Phase C — Parity Verification & Legacy Retirement
1. Run shadow/parity verification across all 12 generation operations checking identical validation errors, media placeholder completion, failure compensation (`serverContext.mediaIds`), safety-skill refusal (`system-safety`), and cost estimates.
2. Only after 100% parity and production soak time, open a dedicated retirement ADR deprecating `ADR-0005` / `ADR-0006` / `Rule R18` and deleting `src/systems/workflow-engine/` cleanly.

---

## Section 13: Phased Implementation Roadmap & Unresolved Design-Tree Open Questions

### 13.1 Greenfield Build Roadmap *(Locked via `/grill-with-docs`)*

> **Order of Work (Locked A13 / A14 / A15 / A22):** Build the clean, complete 16-file `flow-engine` from scratch directly on **Redis + BullMQ** (no throwaway RAM-only queue phase; `npm test` injects in-memory boundary fakes per `Rule R20`), exposing `#flow-engine/tools` ONLY (zero frontend, zero HTTP inside the engine) while leaving legacy `src/systems/workflow-engine/` and root `worker.js` untouched. Flow storage (`FlowStoreService`) and additional nodes follow cleanly afterward without touching the core. <!-- no-check -->

| Milestone | Core Deliverables | State / Storage Mode | Mandatory Verification Gate |
| :--- | :--- | :--- | :--- |
| **V1: Complete Clean-Room `flow-engine` (Redis + BullMQ From Day 1)** | Pure Engine Core (`Rule R21`: `NodeRegistry` with `typeVersion` + `visibility: "system" \| "public"`, acyclic max-1-in-edge `flowValidator` rejecting system nodes & forward expression refs, `structuredClone` start-time snapshot, `NodeExecutionContext`, sequential fail-fast `FlowExecutor` with **zero engine retries** and unimplemented `stopRequested` hook), zero-`eval` Expression Resolver locking `{{ $node["id"].json.<field> }}`, `{{ $json.<field> }}`, `{{ $trigger.<field> }}`, **2 real nodes (`Text` & `LLM` via `#models/tools` unified `runModel`)**, isolated `RunHistoryService` (`@owns`, Rule R9, 4 clean CRUD ops + narrow write-only `history` port) + single `public.flow_runs` table (`<= 64 KB` compact `final_output` only — zero prompts/inputs/intermediates), Redis `ActiveRunsStore` (`EXPIRE` TTL) + BullMQ `flowWorker` (`concurrency: 3–6`, `attempts: 1`, `maxStalledCount: 0`) + `FlowManagerService` (idempotency dedupe + `getStatus` Redis→History fallback) + `StuckRunSweeperService`, `#flow-engine/tools` (`validateFlow`, `runFlowDirect`, `startRun`, `getStatus`, `listRuns`, `getRun`, `deleteOldRuns`, `startFlowWorker`, `stopFlowWorker` + frozen `backendTools`/`historyTools`/`workerTools`/`directTools`; dedicated `flow-worker.js`; root `worker.js` untouched). **Zero per-user caps inside the engine.** | **Redis Hash (`EXPIRE`) + BullMQ `flow-runs` + Worker RAM** (cleared in `finally`); Postgres single `public.flow_runs` history table only; in-memory fakes for `npm test`. | Concurrent "Cat vs. Car" isolation test, duplicate `idempotencyKey` dedupe test, `getStatus` live→history fallback test, `visibility: "system"` rejection, acyclic max-1-in-edge & forward-ref rejection, fail-fast zero-retry test, `64 KB` `final_output` & zero-prompt persistence test, history-write-failure resilience test, stuck-run sweeper test, `Rule R20` & `Rule R21`, `npm run gate` green. | <!-- no-check -->
| **Follow-up 1: Flow Storage (`FlowStoreService`)** | Isolated `FlowStoreService` (`public.flows`, **overwrite on edit**, zero `workflow_versions`) exposing 4 clean CRUD ops (`saveFlow`, `getFlow`, `listFlows`, `deleteFlow`) + `listPublicNodeTypes` on `#flow-engine/tools`. *(Any external HTTP consumer wires onto `#flow-engine/tools` outside the engine.)* | Postgres `public.flows` + `public.flow_runs`. | Overwrite-on-edit storage tests, `visibility: "system"` save-time rejection, `Rule R20`, `npm run gate` green. |
| **Follow-up 2: Production Nodes** | Additional Base Nodes (generation nodes returning `{ url, mimeType }` only, separate Save node returning `mediaId`, etc.) added strictly inside `internal/nodes/` without modifying `internal/core/`. | Engine remains storage-agnostic and node-internals-agnostic. | Storage-agnostic engine test, `mediaId`-only history test, `npm run gate` green. |
| **Post-V1 / Later (`DEFERRED`)** | Layer 2 Composites ("big nodes", base-only, no nesting) + composite versioning; Credentials Vault (AES-256-GCM AAD + OAuth2 PKCE) & Automation Integrations (Drive, Notion, Sheets, Telegram, Email); `condition`/`merge`/`loop`/`wait` & pipes/`$loop`/`$vars`/`$media`; Billing / Two-Phase Credits (`ADR-0018` exit); Durable Async Wait/Resume (`Engine v2`, `workflow_wait_tokens`, Stage-2 `#models/tools` async, Watchdog reconcile); Fair Dispatcher; `cancel` (charge completed/in-progress, refund rest); `pinData`/partial execution; Strangler cutover & retirement of legacy `workflow-engine`. | Full multi-worker durable backend stack (Sections 5–12 reference). | Dedicated ADRs & vertical-slice tickets per post-V1 milestone. |

### 13.2 Settled vs. Remaining Open Questions (Phase 1 Grilling Scope)

#### Already Settled (Locked — Do NOT Re-Grill)
- **Engine-Only, User-Quota-Free & Zero Frontend:** Zero frontend/UI/canvas scope; engine is 100% transport-agnostic and exposes **`public/tools.js` (`#flow-engine/tools`) ONLY** (zero Express/HTTP/controllers inside the engine); zero per-user caps/quotas inside the engine (worker concurrency `3–6` only) *(Locked A14, A15, A16)*.
- **Fail-Fast & Storage-Agnostic:** Zero engine-level retries (nodes/providers own network/connection retries; timeouts stay on engine); engine cares only about running and recording history—saving outputs is purely a node's job *(Locked A17, A18)*.
- **Clean Redis + BullMQ From Day 1 & Crash Recovery:** Build directly on Redis Hash (`EXPIRE`) + BullMQ `flowWorker` (`concurrency: 3–6`, `maxStalledCount: 0`) + Worker RAM (no throwaway RAM-only queue phase; `npm test` injects in-memory fakes); crash = fail + `StuckRunSweeperService`; Postgres = history only (single `public.flow_runs` table behind isolated 4-op `RunHistoryService` + write-only `history` port; compact `<= 64 KB` `final_output` only, zero prompts/inputs/intermediates) *(Locked A1, A2, A4, A11, A12, A21, A22)*.
- **Versioning, Idempotency, `getStatus` & Worker Tools:** No workflow versioning (overwrite on edit + start-time snapshot + node `typeVersion`); duplicate `(userId, idempotencyKey)` returns existing `{ runId, status }`; `getStatus` checks Redis first and falls back to `RunHistoryService.getRun`; `startFlowWorker`/`stopFlowWorker` exported on `#flow-engine/tools` with root `worker.js` untouched until production enablement; `cancel` deferred *(Locked A3, A5, A13, A22)*. <!-- no-check -->
- **V1 Nodes, Topology, Visibility, Expressions & Billing:** Text + LLM only in V1; acyclic DAG with max 1 incoming `main` edge per node; `visibility: "system" | "public"` enforced by backend (`allowSystemNodes = false` default); V1 expressions locked to `{{ $node["id"].json.<field> }}`, `{{ $json.<field> }}`, `{{ $trigger.<field> }}` resolved pre-execute; Billing out of V1 *(Locked A6–A10, A20, A22)*.

#### Remaining Open Items (FRONTIER EMPTY — `/grill-with-docs` Settled!)

All Round 1 and Round 2 design-tree questions are now **100% settled** and committed across:
- `docs/agents/GLOSSARY.md` (`Flow Engine`, `Flow`, `Flow Run`, `Run History`, `Text Node`, `System Node`, `Public Node`, `Save Node`)
- `docs/adr/0021-flow-engine-isolated-tools-only-system.md` (`src/systems/flow-engine/`, `#flow-engine/tools`, async `startRun`, `allowSystemNodes = false`, `Rule R21`, Approved Seam Table)
- `docs/adr/0022-flow-engine-v1-ephemeral-state-and-history-only-db.md` (`ActiveRunsStore`, `public.flow_runs`, write-only `history` port, zero versioning, strict fail-fast zero retries, storage-agnostic engine, additive `maxTokens` pass-through in `#models/tools`).

---

## Section 14: Canonical Glossary, Terminology Disambiguation & Repo Gotchas Cheat Sheet

### 14.1 Legacy `docs/agents/GLOSSARY.md` Collision & Disambiguation Table

`docs/agents/GLOSSARY.md` (`[Code-Verified Repo Fact]`) already owns specific canonical terms for legacy System 6 (`workflow-engine`) and System 1/4 (`generation` / `workspace`). New engine specifications MUST never silently overload these reserved terms—settle exact canonical names during Phase 1 `domain-modeling` and update `docs/agents/GLOSSARY.md` inline:

| Existing Reserved Term in `docs/agents/GLOSSARY.md` | Current Legacy Meaning (DO NOT ERASE) | New 7th Business System Concept (Disambiguate in Phase 1) |
| :--- | :--- | :--- |
| **`Standalone Workflow Engine (workflow-engine)`** | System 6 (`src/systems/workflow-engine/`), queue-free, DB-free V3 DAG runner (Rule R18). | **Next-Gen Workflow System (`<new-system>`):** System 7 (`src/systems/<new-system>/`), durable multi-tenant n8n-style workflow platform with Postgres state, Engine v2, credentials & composites. |
| **`Workflow`** | Immutable declarative V3 DAG blueprint inside legacy `workflow-engine` (e.g., `image-generation-v3`). | **User Workflow / Flow Definition (passed in `startRun` in V1; `public.workflows` overwrite-on-edit in Phase 3, zero versioning):** Declarative execution graph (nodes with `typeVersion`, source-indexed connections, settings — zero UI metadata). |
| **`Workflow Run`** | Single ephemeral in-memory execution of a legacy V3 `Workflow` inside `useCaseWorker`. | **Flow Execution / Run (temporary RAM→Redis state; history stored in single `public.workflow_runs` table):** Execution instance with start-time workflow snapshot and write-only history summary (no prompts/payloads persisted). |
| **`Generation`** | Async AI execution record (`public.generations`) via `POST /v1/generations` targeting an `Asset` or `Character`. | Remains System 1 (`generation`). A Flow Execution may invoke `#models/tools` directly or wrap generation steps without conflating rows in `public.generations`. |
| **`Asset` / `Media`** | System 4 (`workspace`) persistent versioned creative container (`Asset`) and raw multimodal file primitive (`Media`). | Referenced by workflow items exclusively as compact **`mediaRefs`** (`{ mediaId, assetId, kind, mimeType }`)—never duplicated raw binaries in workflow tables. |

#### Core Workflow Engine Curriculum Vocabulary (Preserved Reference)
- **Modular Monolith:** Single codebase partitioned into isolated Business Systems with strict black-box contracts (`public/api.js`, `public/tools.js`), low coupling, and high cohesion.
- **API Contract (`public/tools.js`):** The sole exposed "menu" of a Business System; all internals (`internal/`) remain private.
- **Event / Transactional Outbox:** Domain fact written atomically and published so other systems react without upward or cyclic imports.
- **Node:** Independent, stateless unit of work exposing a pure-JSON `description` (card/UI schema), Zod `paramsSchema`, `estimateCost`, and `execute` (plus optional `resume`/`reconcile`).
- **Edge / Connection:** Directed link stored in a source-indexed map (`connections[src][channel][outIdx]`) carrying channel (`main`/`error`/`ai_tool`) and `kind` (`normal`/`loop_back`/`subnode`).
- **Manager (`WorkflowManager` / `RunOrchestrator`):** Singleton intake & lifecycle coordinator that validates, enforces quotas/holds, snapshots, and dispatches—never executes nodes itself.
- **Executor (`WorkflowExecutor`):** Ephemeral per-run instance running the dynamic step loop with isolated state (`RunExecutionState`), zero shared mutable globals.
- **`nodeExecutionStack` / `waitingExecution` / `runData`:** The 3 serializable core engine structures tracking ready tasks, multi-input fan-in buffers, and completed node outputs.
- **`Item` (`WorkflowItem`) & `pairedItem`:** Standard data unit (`{ json, mediaRefs?, pairedItem? }`) flowing across edges while preserving exact upstream item lineage.
- **Registry (`NodeRegistry`):** Boot-time fail-fast dictionary indexing nodes by `${name}@${version}`.
- **Hook (`LifecycleHooks`):** Engine-emitted lifecycle signal (`workflowExecuteBefore`, `nodeExecuteBefore`, `nodeExecuteSuspend`, `nodeExecuteAfter`, `workflowExecuteAfter`, `workflowExecuteFailed`) decoupling the pure engine from Postgres/Billing/SSE.
- **Queue / Worker / Concurrency:** BullMQ ID-only job queue (`wf-exec-jobs`), stateless worker pool, and two-tier per-user fairness + worker concurrency caps.
- **Idempotency & Full-Jitter Backoff:** Preventing duplicate side effects/charges via unique `(runId, nodeId, runIndex, attemptGroup)` keys + randomized exponential retry delays.
- **Ledger:** Append-only financial record (`public.transactions` via `#billing/tools`) tracking holds, settlements, and refunds instead of overwriting balances in place.
- **Composite Node / Skill ("Big Node", Layer 2 — `DEFERRED (post-V1)`):** Reusable workflow built strictly from Layer 1 Base/System Nodes (no nesting), published as one public node with encapsulated secret prompts and inherited capabilities.
- **Durable Execution (`DEFERRED (post-V1)`):** Post-V1 execution mode surviving worker crashes and multi-minute waits via persisted control-plane state and wait tokens (`workflow_wait_tokens`).
- **History (`RunHistoryService` / `history` port):** Single-table Postgres run archive (`public.workflow_runs`) recording status, cost, final output (`mediaIds` only), error, timestamps, and per-node status/cost/error JSONB without prompts/payloads; the engine writes to it strictly through a write-only port (`startRun`, `finishNode`, `finishRun`), never reads it to execute, and never fails a run on a history write error.
- **Text node (`core.text`):** V1 public Base Node taking a `text` parameter (expressions allowed; usable as system prompt, idea, or any text) and outputting `{ text }`.
- **System node (`visibility: "system"`):** Base Node restricted exclusively to internal workflows and team-authored Composites; rejected by the backend at both workflow-save time and run time if referenced by a user workflow.
- **Public node (`visibility: "public"`):** Node permitted inside user-authored workflows and exposed in the public node catalog.
- **Save node (`workspace.save_media` — Phase 2):** Separate Base Node that takes a generation node's expiring `{ url, mimeType }` output, persists it via `#workspace/tools`, and returns a permanent `mediaId` so unsaved intermediate generations never enter the media library.

---

### 14.2 Repo-Specific Non-Obvious Gotchas Cheat Sheet (`[Code-Verified Repo Fact]`)

High-leverage traps verified from live `apiOpenArt` tooling that agents MUST respect on every turn:

1. **ADR Numbering Starts at `0021`:** Highest existing ADR is `docs/adr/0020-public-seam-testing-and-boundary-fakes.md`. Name new ADRs `docs/adr/0021-<kebab-slug>.md`, `0022-...`. Apply the **3-gate ADR filter** (hard to reverse + surprising without context + real trade-off). If challenging an existing ADR, use explicit conflict callout format (`> _Contradicts ADR-NNNN (...), worth reopening because…_`).
2. **GitHub Issue Tracker & Project Board (`jihedchaabani4-cloud/openArtServerAPI`):**
   - All specs & tickets live as GitHub Issues (PRs are NOT the triage surface; see `docs/agents/issue-tracker.md`).
   - Installed `gh` CLI (`v2.103.3`) natively supports `--parent <SPEC_NUM>` and `--blocked-by <CSV>` when creating child tickets (publish blockers first!).
   - **Verified Labels Only:** Canonical triage labels are `needs-triage`, `needs-info`, `ready-for-agent` *(default for approved specs & tickets)*, `ready-for-human`, `wontfix` (plus `enhancement`, `bug`, `documentation`, `duplicate`, `good first issue`, `help wanted`, `invalid`, `question`). **TRAP:** Labels `feature` and `qa` do **NOT** exist in this repo—never pass them to `gh issue create`!
   - **Project Board `#1` (`OpenArt Roadmap`) Placement IDs:**
     - Project ID: `PVT_kwHOEDtPJc4BrAGe`
     - Status Field ID: `PVTSSF_lAHOEDtPJc4BrAGezhpUs5s`
     - `Ready` Option ID: `5f5e8749` (`Backlog`: `1c0fbd24`, `Building`: `a9da619f`, `QA`: `f833fb32`, `Review`: `226c7647`, `Blocked`: `e647f5ac`, `Done`: `bb460733`)
3. **`scripts/check-doc-paths.cjs` Gate Trap:** Scans root docs + ALL `docs/**/*.md` files! Every inline backtick token outside fenced code blocks matching `/^[A-Za-z0-9_@.\-\/\[\]]+\.(?:c?js|mjs|jsx|tsx?|md|sql|json|css|mdc|sh)$/` MUST exist on disk unless it contains `<`, `*`, `NN`, `YYYY`, starts with `http(s):`, or the line carries `<!-- no-check -->`. Watch out for sneaky non-file tokens ending in `.json` (like `item.json` or `out.json`)!
4. **Rule `R20` (ADR-0020) Is IMMEDIATELY Active on Any 7th System:** Any new test under `tests/systems/<new-system>/**` is immediately checked by `R20` (`R20_PENDING_SYSTEMS` only exempts `workspace`, while dormant `billing` is skipped separately by `sys === 'billing'` per ADR-0018). Zero `internal/**` or `src/container.js` imports, zero `readFileSync`/`readFile(`, zero `process.exit(`—test exclusively via `#<new-system>/api` and `#<new-system>/tools` with boundary fakes! Also add `"tests/systems/<new-system>/*.test.js"` to `package.json#scripts.test`, and remember `scripts/gate.cjs` fails on ANY skipped test or `describe` suite.
5. **Silent `arch-check.cjs` & Route Audit Traps:**
   - **Rule R9:** Every `*Service.js` MUST include `@owns <text>` in its top comment.
   - **Rule R12:** Never name a non-DB HTTP/OAuth helper `*Client.js` outside `internal/(<mod>/)?db/` or `storage/`.
   - **Rule R6:** Every `SECURITY DEFINER` Postgres function MUST declare `SET search_path TO 'public', 'pg_temp'` and `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;`.
   - **Rule R7:** Never write `!== false` in files matching `/media|upload|storage|rollback|reaper|cleanup/i`—always use `=== true`.
   - **`TEST R4-GENERIC` (`tests/architecture/containerAndRoutesAudit.test.js`):** Every authenticated `/v1/*` route with a `:param` MUST register an ownership resolver in `src/container.js` AND an explicit foreign-user `404` refusal test in `explicitRefusalRoutes`.
   - **`gen-openapi.cjs`:** Zod v4 `v1OpenApiRoutes` (`src/api/docs/openapi.js`) is the single source of truth for OpenAPI 3.1 + Postman collections (`npm run openapi -- --check`). Never hand-edit `postman/apiOpenArt-v1.postman_collection.json`.
   - **`arch-baseline.json` = `{}`:** Zero ratchet exceptions allowed.
6. **Model-Invoked vs. User-Invoked Skills Distinction:** Model-invoked skills (`grilling`, `domain-modeling`, `codebase-design`, `create-issue`, `research`, `prototype`, `tdd`, `ponytail`, `code-review`, `ponytail-review`, `diagnosing-bugs`, `pr`, and Postman `api-documentation`/`api-engineer`/`api-testing`/`webhook-testing`) can be invoked autonomously by Gemini Neon; user-invoked skills (`/to-spec`, `/to-tickets`, `/implement-spec`, `/grill-with-docs`, `/improve-codebase-architecture`) carry `disable-model-invocation: true` and can ONLY be triggered by the human.
7. **Mandatory Commit Gate Commands:**
   ```bash
   npm run arch                     # Rules R1–R20 + Tarjan static cycle detector (arch-baseline.json = {})
   npm run catalog                  # Regenerates & verifies docs/agents/service-catalog.md
   npm run openapi -- --check       # Verifies Zod v4 -> OpenAPI 3.1 + Postman 100% route parity
   node scripts/check-doc-paths.cjs # Verifies all file paths referenced in markdown docs
   npm test                         # Runs active hermetic test suite (zero skipped tests)
   npm run gate                     # Unified gate (all of the above + staged/unstaged secrets scan)
   ```
