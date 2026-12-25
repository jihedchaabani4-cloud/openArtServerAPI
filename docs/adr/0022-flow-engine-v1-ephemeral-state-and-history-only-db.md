# ADR-0022: `flow-engine` V1 Ephemeral Run State, Single History Table, Fail-Fast Execution, and Storage-Agnostic Design

- **Status:** Accepted
- **Date:** 2026-12-24
- **Supersedes / Updates:** Scopes V1 persistence and execution semantics for `docs/adr/0021-flow-engine-isolated-tools-only-system.md`; respects dormant billing per `docs/adr/0018-v1-domain-consolidation-and-dormant-billing.md`.

## Context

Full n8n-style durable execution (checkpointing every step in Postgres, Watchdog provider reconciliation, multi-table versioning, cancel credit reconciliation, and automatic engine retries) introduces high schema and operational complexity before the core `flow-engine` is even proven. A future engineer reading a minimal V1 engine might mistakenly assume missing checkpointing, missing workflow versioning, missing engine retries, or missing auto-saving are oversights rather than deliberate architectural boundaries.

## Decision

1. **Temporary Runtime State (Redis + BullMQ Directly From Day 1) & Exact 4-Bucket Boundary; Worker Crash = `failed`:**
   - Build directly with clean Redis + BullMQ from Day 1 (no throwaway RAM-only queue phase; `npm test` injects fast in-memory fakes behind the queue and active-run ports per `Rule R20`). Active run state is strictly ephemeral and separated across four clean boundaries:
     - **Manager RAM (`FlowManagerService`):** Holds `flow`/`input` only for milliseconds during validation, `structuredClone` snapshotting, and BullMQ enqueue; freed immediately upon returning `{ runId, status: "pending" }`.
     - **Live Status (`ActiveRunsStore` — Redis Hash `EXPIRE`):** Lightweight `{ runId, userId, status, currentNode, startedAt }` stored in Redis Hash (`flow:run:{runId}`) with `EXPIRE` TTL (verify Redis `maxmemory-policy noeviction` and persistence before production) to answer fast live `getStatus` queries.
     - **Queue Job (BullMQ `flow-runs` + `flowWorker`):** Delivery envelope ONLY (`{ runId, userId, snapshot, input }`, `attempts: 1`, `removeOnComplete: true`, `maxStalledCount: 0`) pulled by `flowWorker` (`concurrency: 3–6` parallel runs) — never mutated for per-node progress.
     - **Worker RAM (`FlowExecutor` + `NodeExecutionContext`):** Holds all intermediate node outputs (`runData`: Node 1 → Node 2) exclusively in isolated per-run Worker RAM and clears 100% in `finally` — never persisted to Redis Hash, BullMQ Job, or Postgres.
   - Keep `maxStalledCount: 0` (never blindly replay a crashed run). If a worker crashes, Worker RAM is lost, Redis Hash expires via `EXPIRE`, and a simple `StuckRunSweeperService` marks runs stuck in `running` beyond max run duration (`30 min`) as `failed` — no checkpointing, no resume, and no Watchdog provider reconciliation in V1.
2. **Postgres Is History Only — Single Table (`public.flow_runs`) Behind One Isolated CRUD Service (`RunHistoryService`):**
   - V1 creates exactly one table, `public.flow_runs` (RLS locked to `service_role`), storing `status` (`pending`, `running`, `completed`, `failed`), `total_cost_credits`, compact `final_output` (**capped at `64 KB`** for V1 terminal `Text`/`LLM` `{ text }` output; future media flows store compact refs like `mediaId`, never expiring provider URLs), `node_summaries` JSONB (per-node status/cost/error/timestamps), `error_summary`, and `created_at` (retention anchor; future `deleteOldRuns` never deletes `running`/`waiting` runs). **`$trigger` inputs, prompts, and intermediate node payloads are NEVER stored anywhere in Postgres.**
   - **`RunHistoryService` (`@owns`, Rule R9) is a dedicated, isolated table service** owning all 4 clean CRUD operations on `public.flow_runs` via `internal/db/` (`Rule R12`): **Add** (`startRun`), **Update** (`finishNode`, `finishRun`, `markStuckFailed`), **Read** (`getRun`, `listRuns`), and **Delete** (`deleteRun`, `deleteOldRuns`). Neither `FlowManagerService` nor `StuckRunSweeperService` ever touches `internal/db/` directly—they interact exclusively through these 4 clean operations. `FlowManagerService.getStatus` checks Redis `ActiveRunsStore` first and falls back to `RunHistoryService.getRun` after completion or TTL expiry. *(Flow storage follows next with a separate isolated `FlowStoreService` owning CRUD on `public.flows`.)*
   - Pure engine core (`FlowExecutor`) receives ONLY the narrow **write-only `history` port** (`startRun`, `finishNode`, `finishRun`) from `RunHistoryService`, **never** reads from history to execute, and logs/swallows any history write failure so it never fails a run.
3. **No Workflow Versioning & Direct Flow JSON in V1:**
   - There is no `workflow_versions` table, publish step, or rollback. In V1, Flow JSON is passed directly to `startRun`; once `FlowStoreService` (`public.flows`) follows next, user edits overwrite in place. Each `Flow Run` freezes a start-time snapshot of the `Flow` so edits never affect active runs; every node retains numeric `typeVersion` to protect existing flows against node upgrades.
4. **Strict Fail-Fast (Zero Engine Retries), Idempotency Deduplication & Expression Contract:**
   - The engine performs **zero automatic retries**: any failing node stops the run immediately. Connection/network retries belong strictly to providers (`#models/tools` already runs jittered retries and circuit breaking) or individual nodes. Engine-level safety timeouts (`60 s` LLM per-node timeout, `30 min` max total run duration) remain enforced.
   - Duplicate `(userId, idempotencyKey)` calls to `startRun` return the existing `{ runId, status }` without starting a duplicate run.
   - V1 expressions lock n8n-aligned syntax: `{{ $node["<nodeId>"].json.<field> }}` (collision-free as `WorkflowItem` grows), alongside `{{ $json.<field> }}` and `{{ $trigger.<field> }}`.
   - `cancel` is deferred post-V1 until monetization clarifies partial-charge semantics (future rule: charge completed or in-progress nodes, refund the rest); keep only a cheap unimplemented `stopRequested` check hook between nodes. Billing/credits remain dormant (`ADR-0018`) and out of V1.
5. **Storage-Agnostic Engine & Unified `#models/tools` `runModel` Seam:**
   - `flow-engine` cares only about running graphs and recording `Run History`. Saving outputs to any destination is purely a node responsibility: Phase 2 generation nodes return `{ url, mimeType }` only without saving, and a separate `Save Node` persists via `#workspace/tools` and returns a permanent `mediaId`.
   - `#models/tools` permanently removed legacy `executeLLM` and `executeGeneration` and unified all model execution (LLM, Vision, Image, Video) behind a single **`runModel({ modelId, prompt, systemPrompt, params, maxTokens, images, jsonMode, userId, timeoutMs, abortSignal })`** entry point (natively passing `max_tokens` through to model manifests). `ai.llm` invokes `ctx.models.runModel(...)` directly. Legacy `src/systems/workflow-engine/` is deprecated and scheduled for future removal.

## Considered Options

- **Postgres checkpointing + Watchdog reconciliation in V1 (9-table schema):** Deferred post-V1; premature operational complexity before `Text` + `LLM` core execution is validated.
- **Engine-owned retries on transient errors:** Rejected to keep single responsibility—`#models/tools` already handles provider retries and duplicating retry loops inside the engine obscures failure semantics.
- **Auto-saving generated media inside generation nodes or the engine:** Rejected because intermediate unsaved generations should never pollute the user's media library and storage destinations belong to explicit destination nodes.

## Consequences

- V1 deploys with a single Postgres migration (`public.flow_runs`), clean Redis + BullMQ (`flowWorker` + Redis Hash `EXPIRE`) directly from Day 1, and a compact ~16-file `flow-engine` implementation (with zero throwaway RAM queue code; `npm test` injects in-memory boundary fakes).
- A server crash terminates in-flight V1 runs cleanly as `failed` after sweeper detection rather than re-running side effects blindly.
- Post-V1 designs (Engine v2, durable wait/resume, composites, credentials vault, billing, cancel) remain documented as `DEFERRED (post-V1)` in `docs/workflow-engine-next/ENGINE_CONTEXT.md` without polluting V1 code.
