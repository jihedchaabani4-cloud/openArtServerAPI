# ADR-0024: n8n-Grade Dynamic Execution Stack, True `pairedItem` Lineage, Single-Flush Run History & Cooperative `cancelRun`

- **Status:** Accepted
- **Date:** 2027-01-01
- **Supersedes / Updates:** Amends V1 static topological fan-in ban, per-node Postgres `finishNode` writes, and deferred `cancel` in `docs/adr/0022-flow-engine-v1-ephemeral-state-and-history-only-db.md` while preserving its 4-bucket ephemeral boundary, Worker RAM hygiene, single `public.flow_runs` history table, and ADR-0023 RAM sub-flow preloading.

## Context

Under ADR-0022 V1, `FlowExecutor` ran a static flat topological loop forbidding single-input fan-in (`FAN_IN_UNSUPPORTED`), executed two Postgres round-trips (`SELECT` + `UPDATE`) on every single node (including skipped nodes), resolved `$node["<id>"].json` by raw `itemIndex` (returning wrong items after `Filter`/`Sort`/`Limit`/`Split Out`/`Merge`), and left `requestStop()` unwired with no public `cancelRun` tool.

## Decision

1. **Modular n8n-Style Dynamic Execution Stack (`nodeExecutionStack` + `waitingExecution`):**
   - Split `src/systems/flow-engine/internal/core/` into cohesive pure Rule R21 modules: `FlowExecutor.js` (dynamic scheduler & sub-flow bridge), `nodeRunner.js` (single unified per-item/batch execution pipeline), `pairedItemResolver.js` (lineage walker), and `errorClassifier.js`.
   - `FlowExecutor` executes active branches dynamically via a topology-ordered `nodeExecutionStack` and `waitingExecution` (for multi-input nodes declaring `description.dynamicInputs: true` or multiple `description.inputs`, such as `core.merge`), eliminating `FAN_IN_UNSUPPORTED`: mutually exclusive `If`/`Switch` branches reconverge directly into any single-input node without a `Merge` node, and multi-branch fan-in executes the target once per active branch (`runIndex = 0, 1, ...`) bounded by `MAX_RUN_NODE_EXECUTIONS = 200`.
   - `flowValidator.js` intentionally retains `CYCLE_DETECTED` and `FLOW_DUPLICATE_CONNECTION` so static `FORWARD_REFERENCE_FORBIDDEN` expression checks remain sound at validation time (bounded loops remain handled by `core.loop@1`).
2. **True `pairedItem` Lineage Without DTO Pollution:**
   - Core item-transforming nodes (`sort`, `limit`, `remove_duplicates`, `split_out`, `merge`, `aggregate`, plus automatic per-item tagging on `filter`, `if`, `switch`, `set`) emit `pairedItem` references that `nodeRunner.js` strips into internal Worker-RAM `portLineage` tables before downstream `NodeExecutionContext` or `finalOutput` ever see them.
   - `expressionResolver.js` delegates `$node["<id>"].json` to `pairedItemResolver.js`, tracing backwards across transforms and multi-input merges with bounded BFS and falling back to index lookup only when no lineage path exists.
3. **Single-Flush Run Persistence (Zero Per-Node DB Round-Trips):**
   - `FlowExecutor` accumulates `nodeSummaries` strictly in Worker RAM and flushes the full map atomically inside ONE `finalizeRun` Postgres `UPDATE` at run completion or failure (cutting a 33-node workflow from ~68 Postgres queries to 2).
   - If `finalizeRun` fails transiently, `flowWorker` writes sanitized, zero-payload `nodeSummaries` into the short-TTL (`300s`) Redis terminal fallback so `getStatus` degrades cleanly without persisting prompts, inputs, or outputs.
4. **Cooperative Multi-Process `cancelRun({ userId, runId })`:**
   - `#flow-engine/tools` exposes `cancelRun` (`24` sealed exports, `15` frozen handle methods), verifying ownership fail-closed, returning `{ cancelled: false, alreadyTerminal: true }` idempotently on finished runs, writing a TTL-bounded Redis cancel marker (`flow:cancel:{runId}`), and immediately aborting any in-process run via `AbortController`.
   - Workers check `isCancelRequested(runId)` before starting queued jobs and before each node, finalizing cancelled runs with `status: "failed"` and `error_summary.code: "FLOW_STOP_REQUESTED"` (requiring zero `public.flow_runs` schema migrations).

## Considered Options

- **Unbounded canvas wire cycles:** Rejected for now because removing DAG topological order breaks static `FORWARD_REFERENCE_FORBIDDEN` pre-run expression verification; `core.loop@1` already covers bounded `count`/`while`/`until` loops safely.
- **Adding a `"cancelled"` enum status in `public.flow_runs`:** Rejected to avoid an unnecessary schema migration; `status: "failed"` with `FLOW_STOP_REQUESTED` preserves existing status contracts and downstream consumers.
- **Attaching `pairedItem` directly on public `ctx.getInputItems()` objects:** Rejected to avoid leaking internal metadata into node DTOs and breaking clean `{ json }` item contracts.

## Consequences

- Multi-node flows execute with zero per-node Postgres latency while retaining identical `node_summaries` durability and Redis fallback guarantees.
- Declarative workflows can freely reconverge `If`/`Switch` branches into shared downstream nodes and safely reference upstream `$node["id"].json` after `Filter`/`Sort`/`Limit`/`Split Out`/`Remove Duplicates`/`Merge`.
- Any caller can cooperatively cancel `pending` or `running` jobs across processes via `#flow-engine/tools` `cancelRun`.
