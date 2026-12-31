# ADR-0023: n8n-Native Start-Time Sub-Flow RAM Preloading and Isolated Child Execution

- **Status:** Accepted
- **Date:** 2026-12-31
- **Supersedes / Updates:** Amends the post-V1 composite/sub-flow deferral in `docs/adr/0022-flow-engine-v1-ephemeral-state-and-history-only-db.md` while strictly preserving its 4-bucket ephemeral boundary, DB-free worker execution, RAM hygiene, single `public.flow_runs` history table, and zero automatic engine retries.

## Context

`docs/adr/0022-flow-engine-v1-ephemeral-state-and-history-only-db.md` deferred sub-flows/composites in V1 so the core linear/branching execution engine could stabilize first. As workflows grow into reusable building blocks (and future platform-trusted feature sub-flows that invoke system workspace nodes), callers need one flow to invoke another without:

1. **Graph flattening/bundling defects:** Compile-time graph flattening breaks per-document node caps, drifts `$trigger`/`$input`/`$node` paired-item semantics, destroys per-call `onError` boundaries, escalates `allowSystemNodes` across the entire parent graph, leaks internal sub-flow node IDs into `flow_runs`, and traps intermediate child payloads in Worker RAM for the entire parent run.
2. **Invented Flow-level schema abstractions:** Adding custom top-level `imports` tables or `settings.outputNodeId` fields diverges from n8n's `Execute Sub-workflow` mental model and bloats `FlowDocumentSchema` for every simple flow.
3. **Worker DB I/O or mid-run drift:** Loading referenced sub-flows lazily inside `FlowExecutor` or `flowWorker` would violate ADR-0022's DB-free Worker RAM boundary and allow concurrent edits to mutate in-flight runs.

## Decision

1. **Strict n8n Parity — Zero Invented Flow-Document Fields:**
   - `FlowDocumentSchema` and `FlowSettingsSchema` stay backward-compatible with zero invented top-level `imports` or `settings.outputNodeId` fields.
   - Sub-flow targets live directly on sub-flow-capable nodes (e.g. saved `workflowId` or inline `workflowJson`) and are discovered generically via optional boot-validated `NodeRegistry` hooks: `usesSubflow`, `subflowRefExtractor`, `rawParamKeys`, `literalEnumParams`, `isPerItem`, `skipOnEmptyItems`, and `maxOutputItems`. Core engine/schema/service modules contain zero hardcoded node type names.
   - `rawParamKeys` prevents parent-scope `flowValidator` and `FlowExecutor` expression scanning/resolution from touching inline child flow parameters (such as `workflowJson`).
   - `literalEnumParams` enforces static literal values on control-flow mode parameters so `isPerItem(node)` is deterministic before execution.

2. **Start-Time Recursive RAM Preloading (`flowSubflowPreloader.js`) & `flowLoader` Port:**
   - `createFlowEngineSystem({ flowLoader = null })` accepts an optional injected async `flowLoader({ flowId, userId }) => { flow, trust: "user" | "platform" } | null` port wired exclusively into `FlowManagerService` (never into `FlowExecutor` or `flowWorker`).
   - Before touching Redis, Postgres, or BullMQ, `FlowManagerService` (`validateFlow`, `runFlow`, `addJob`) runs `preloadSubflows` (`src/systems/flow-engine/internal/schema/flowSubflowPreloader.js`) to recursively discover, load, deduplicate, and validate all referenced saved and inline sub-flows:
     - **Cycle detection runs before depth bounds** (`FLOW_SUBFLOW_CYCLE` on `A -> A`, `A -> B -> A`, `A -> B -> C -> A`, and circular inline JS objects).
     - **Hard static bounds:** `MAX_SUBFLOW_DEPTH = 3` (`FLOW_SUBFLOW_DEPTH_EXCEEDED`), `MAX_PRELOADED_SUBFLOWS = 20` unique saved workflows (`FLOW_SUBFLOW_LIMIT_EXCEEDED`), `MAX_BUNDLE_NODES = 200` unique nodes across root and all unique sub-flows (`FLOW_BUNDLE_LIMIT_EXCEEDED`), while each individual Flow document retains `MAX_FLOW_NODES = 50`.
     - **Diamond deduplication:** Each unique `workflowId` is loaded via `flowLoader` at most once and counted once against `MAX_BUNDLE_NODES`, while checking worst-case `childDepth + cached.maxSubtreeDepth <= MAX_SUBFLOW_DEPTH`.
     - **Per-scope privilege isolation:** Each saved sub-flow is validated under its own `trust === "platform"` boundary (never escalating the parent or child user/inline scopes). Inline sub-flows are ALWAYS untrusted (`trust: "user"`, `allowSystemNodes: false`) even inside a trusted parent.
   - `addJob` deep-freezes the flat deduplicated `{ byId }` map into `preloadedSubflows` inside the BullMQ job envelope (omitting the property entirely when a flow has no saved sub-flows so import-free envelopes remain byte-for-byte unchanged).
   - Workers (`src/systems/flow-engine/internal/workers/flowWorker.js` and `flow-worker.js`) forward `job.preloadedSubflows ?? null` into `runFlow`, which verifies the preloaded map synchronously via `validatePreloadedSubflows` with **zero `flowLoader` / DB calls** — guaranteeing both DB-free Worker execution and start-time snapshot pinning against concurrent edits.

3. **Isolated Child `FlowExecutor` Runtime & Sealed `ctx.subflow` Port:**
   - `NodeExecutionContext` attaches the frozen 13th key `ctx.subflow = Object.freeze({ run })` **only** to nodes declaring `usesSubflow: true`; all other nodes retain their exact 12 frozen keys.
   - `ctx.subflow.run({ workflowId, workflowJson, input, items })` resolves the child 100% from RAM, enforces `MAX_SUBFLOW_DEPTH = 3`, and spawns a fresh isolated `FlowExecutor` sharing parent `runId`, `userId`, `models`, `workspace`, `signal`, `shouldStop`, monotonic `nodeDeadlineMs`, and a shared mutable `stepBudget` (`MAX_RUN_NODE_EXECUTIONS = 200` total executed steps across parent and all children).
   - Child runs execute with `NOOP_WRITE_ONLY_HISTORY` and `onNodeStart: null` so `public.flow_runs.node_summaries` records only parent nodes and Redis live `currentNode` is never clobbered.
   - **n8n automatic output return:** A sub-flow tracks `lastActiveTerminalNodeId` across active terminal nodes (skipped inactive branch nodes never overwrite it), clones only that terminal node's output items before `finally`, and unconditionally wipes 100% of child `runData`, `portOutputs`, `skippedNodes`, timers, and abort listeners in `finally`.
   - **Error boundary & redaction:** Unrecoverable errors (`FLOW_RUN_TIMEOUT`, `FLOW_STOP_REQUESTED`, `FLOW_FORBIDDEN_NODE`, `FLOW_EXECUTION_BUDGET_EXCEEDED`) pass through with their original code (bypassing parent `onError`). Child self-timeouts (`settings.timeoutSeconds` shorter than parent budget) abort with `FLOW_NODE_TIMEOUT` and map to transient `FLOW_SUBFLOW_FAILED`, allowing parent `onError` recovery. All recoverable child failures log full internal diagnostics to Pino (`FLOW_SUBFLOW_EXECUTION_FAILED`), scrub `childNodeId` from user-facing `errorSummary` (reporting parent `callerNodeId`), and redact `platform`-trusted internal errors except intentional `core.stop_and_error@1` (`FLOW_STOPPED_WITH_ERROR`) messages.

## Considered Options

- **Compile-time graph flattener/bundler:** Rejected due to node-cap conflicts, `$trigger`/`$input`/paired-item semantic drift, broken `onError` boundaries, privilege escalation of `allowSystemNodes`, Worker RAM bloat, and internal node leakage.
- **Lazy runtime DB loader in Worker:** Rejected because it violates ADR-0022's DB-free Worker RAM boundary and breaks snapshot pinning when saved sub-flows are edited mid-run.
- **Custom top-level `imports` + `settings.outputNodeId` schema extensions:** Rejected in favor of strict n8n parity where sub-flow references live on nodes and output returns automatically from the last executed terminal node.

## Consequences

- `#flow-engine/tools` retains its exact 19 exports and 9 frozen handle methods with zero breaking changes to existing flows or tests.
- Workers remain 100% DB-free while supporting multi-level sub-flow composition, per-item iteration, multi-item forwarding, and future platform-trusted composite sub-flows.
- Built-in public sub-flow execution nodes (such as `core.execute_flow@1`) can now be implemented purely on top of these generic `NodeRegistry` and `ctx.subflow` primitives without touching `FlowExecutor` or `FlowManagerService`.
