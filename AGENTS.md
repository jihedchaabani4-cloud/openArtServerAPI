# AGENTS.md / CLAUDE.md — Master AI Agent Operating Rules (`apiOpenArt`)

> **READ THIS FIRST:** This file is the single authoritative entry point for any AI coding agent (Claude Code, Cursor, Gemini, Windsurf, Copilot) or engineer working in `apiOpenArt`. Do not rely on legacy mental models; strictly follow the architecture and rules defined here.

---

## 1. Repository Map (Zero-Duplication Canonical Structure)

All production source code lives exclusively in **`src/api/`**, **`src/shared/`**, **`src/systems/`**, and **`src/container.js`**.  
Creating new top-level code directories (such as `controllers/`, `routes/`, `lib/`, `src/domain/`, `src/platform/`, `src/db/`, `src/services/`, `src/models/`, or `src/v2/`) is **strictly forbidden** and blocked by `Rule R17` in `scripts/arch-check.cjs`.

```text
apiOpenArt/
├── index.js                          # Process 0: HTTP API Server bootstrap (Express, /health, /ready, /v1/*)
├── flow-worker.js                    # Process 1: Dedicated Flow Engine Worker bootstrap (consumeJobs -> runFlow)
├── package.json                      # Subpath imports (#shared, #shared/redis, #<system>/api, #<system>/tools)
├── arch-baseline.json                # Must ALWAYS remain {} (0 violations)
├── CLAUDE.md / AGENTS.md             # This file — Master Agent Instructions
├── docs/
│   ├── architecture/
│   │   ├── SYSTEMS_ARCHITECTURE.md   # Deep guide to the 5 Business Systems & internal services
│   │   └── ARCHITECTURE_RULES.md     # Complete specification of Rules R1–R22 & protocols
│   └── agents/
│       ├── GLOSSARY.md               # Canonical domain & architectural vocabulary
│       └── service-catalog.md        # Auto-generated catalog of public tools & API routes
└── src/
    ├── container.js                  # Dependency wiring across system public gateways ONLY
    ├── api/
    │   ├── v1/routes.js              # Main /v1/* Router mounting active #<system>/api gateways
    │   ├── docs/                     # Compiled OpenAPI 3.1 spec (/v1/openapi.json) & Scalar UI (/v1/docs)
    │   └── probes/                   # Health (/health) and Readiness (/ready) probes
    ├── shared/                       # Pure technical kernel (#shared) — ZERO domain/DB/Redis eager coupling
    │   ├── config/                   # Validated envConfig & rateLimitPolicies
    │   ├── db/                       # Raw Supabase factory (#shared/db/supabase.js)
    │   ├── errors/                   # AppError, CrudServiceError, ErrorSystem, errorPolicy, sanitizeError
    │   ├── logger/                   # Pino structured logger + AsyncLocalStorage context
    │   ├── redis/                    # Lazy Redis connections (#shared/redis, lazyConnect: true)
    │   └── utils/                    # Pure helpers (pathUtils, templateUtils, mediaTypeUtils, mediaReferenceUtils, ratioUtils, cursor, validateSchema)
    └── systems/                      # The 5 Isolated Black-Box Business Systems
        ├── models/                   # Models Management (pure stateless provider/pricing kernel; unified runModel ONLY)
        ├── billing/                  # Billing & Wallet (dormant/unwired per ADR-0018)
        ├── workspace/                # Standalone-Portable Workspace — Data, Media & Organization (Rule R19, ADR-0019)
        ├── identity/                 # Identity & Security
        └── flow-engine/              # Full n8n-grade general workflow engine + AI generation extension layer (Rules R21 & R22, ADR-0021..0024)
```

---

## 2. Standard Anatomy of Every Business System

Every Business System inside `src/systems/<system>/` follows the exact same internal folder structure:

```text
src/systems/<system>/
├── public/
│   ├── api.js            # Express Router mounted by src/api/v1/routes.js (HTTP-facing systems ONLY)
│   └── tools.js          # Pure async DTO functions called by other systems & workers
└── internal/             # STRICTLY PRIVATE — Never imported outside src/systems/<system>/
    ├── controllers/      # Express request/response handlers wired into public/api.js
    ├── services/         # Core domain & business services + serviceAccessor.js
    ├── db/               # <system>Client.js + Repositories (Exclusive table owners)
    └── errors.js         # Single unified file for all system-specific AppError subclasses
```

*(Systems with specialized engines or nested feature modules include dedicated internal subfolders such as `workspace/internal/{media,projects,folders,characters,elements,assets,trash}`, `flow-engine/internal/{schema,core,nodes,services,workers,db}`, `models/internal/{registry,execution,runtime,manifests,pricing,mapping,schema}`, or `identity/internal/middleware`.)*

---

## 3. The 10 Golden Rules for Coding Agents

1. **Never Bypass `public/tools.js` & Workspace 7-Module Black-Box DAG (`Rule R10`):**
   When System A needs data or actions from System B, import **exclusively** from `#<system_b>/tools`. Never import anything from `src/systems/<system_b>/internal/**`. Inside `src/systems/workspace/internal/`, the 7 stratified peer modules obey a strict 5-layer DAG (`media` L0 ← `projects` L1 ← `{folders, characters, elements}` L2 ← `assets` L3 ← `trash` L4): peer modules may import ONLY leaf root files (`internal/errors.js`, `internal/ownership.js`) and allowed lower-layer `internal/<mod>/tools.js` (never deep sibling subpaths and never root aggregators `bootstrap.js` / `ownershipResolvers.js` / `httpAuth.js`); root aggregators and `public/tools.js` may only import root files and `internal/<mod>/tools.js`.
2. **Never Import Your Own Public Barrel (`Rule R11`):**
   Files inside `src/systems/<system>/internal/**` must use relative imports (`../services/...`, `../db/...`) and must **never** import from their own `public/api.js` or `public/tools.js`.
3. **Database & Supabase Isolation (`Rule R12`):**
   `@supabase/supabase-js` and `#shared/db/supabase.js` may **only** be imported inside `src/systems/*/internal/(<module>/)?db/**` and `src/systems/*/internal/(<module>/)?storage/**`. Controllers and services must call repository methods—never raw Supabase queries.
4. **Express Confinement (`Rule R13`):**
   `express`, `multer`, and `cookie-parser` are confined to `index.js`, `src/api/`, `public/api.js`, and `internal/(<module>/)?middleware/`; HTTP `req`/`res` objects are confined to `src/api/`, `public/api.js`, `internal/(<module>/)?controllers/`, and `internal/(<module>/)?middleware/`. Never pass `req`, `res`, or raw DB clients into `public/tools.js`, `internal/<module>/tools.js`, or `internal/(<module>/)?services/`.
5. **Zero Circular Dependencies (`Rule R14`):**
   Both static `import`/`require` and dynamic `await import(...)` are scanned by Tarjan's SCC algorithm at both file and system levels. Circular dependencies are strictly prohibited.
6. **Closed `package.json` `#imports` & Standalone Allowlists (`Rule R15`, `Rule R18`, `Rule R19`, `Rule R21`):**
   Only `#shared`, `#shared/redis`, `#shared/db/supabase.js`, `#<system>/api`, and `#<system>/tools` are permitted in `package.json#imports`. Inside `src/systems/workflow-engine/**`, `Rule R18` enforces a strict closed allowlist (zero Redis, BullMQ, Supabase, Express, or peer-domain imports). Inside `src/systems/workspace/**`, `Rule R19` enforces a closed standalone portability allowlist (zero `#identity/*`, `#models/*`, `#generation/*`, `#billing/*`, `#workflow-engine/*`, `#shared/redis`, or AI/queue SDKs — host auth & unified `runModel` are injected via `createWorkspaceSystem`). Inside `src/systems/flow-engine/**`, `Rule R21` enforces a tools-only boundary (zero `public/api.js`, zero Express/HTTP, zero static peer-system imports; pure `internal/{schema,core,nodes}/**`; only `RunHistoryService` and `FlowStoreService` may import `internal/db/**`).
7. **Zero Outbound Legacy Imports & Folder Lock (`Rule R16` & `Rule R17`):**
   All code inside `src/systems/**` and `src/shared/**` is self-contained. Never create files or folders outside `src/{api,shared,systems}`.
8. **Environment Variables & Logging (`Rule R2` & `Rule R3`):**
   Never use `console.log`/`console.warn`/`console.error` (use `createLogger` from `#shared`). Never read `process.env` directly in services or controllers (use `envConfig` from `#shared`).
9. **Dormant Billing (`ADR-0018`):**
   `billing` stays intact in the repo but unwired from runtime until re-enabled.
10. **Zero Ratchet Tolerance (`arch-baseline.json` = `{}`):**
    `arch-baseline.json` and `arch-exceptions.json` must remain completely empty (`0` violations). Never add exceptions to silence a rule violation.
11. **Unified `#models/tools` Execution (`runModel` ONLY — `executeLLM` & `executeGeneration` Removed):**
    `executeLLM` and `executeGeneration` have been **permanently removed** from `#models/tools`. `models` exposes ONE unified model execution function — **`runModel({ modelId, prompt, systemPrompt, params, maxTokens, images, jsonMode, references, userId, timeoutMs, abortSignal })`** — across every model domain (LLM, Vision, Image, Video). Every caller and node chooses its model explicitly via `modelId` and invokes `runModel`. Never reintroduce, import, or reference `executeLLM` or `executeGeneration`.
12. **Legacy `workflow-engine` & `generation` Permanently Removed — Build Exclusively on `flow-engine`:**
    Legacy `workflow-engine`, legacy `generation`, and the old root worker have been **permanently removed**. Build all flow, node, and AI generation orchestration strictly inside `src/systems/flow-engine/` (`#flow-engine/tools`: flat general tools — base single-run `listNodeTypes`/`validateFlow`/`runFlow` [sole execution tool], multi-job Redis queue `addJob`/`consumeJobs`/`getStatus`/`cancelRun`, history `getRun`/`listRuns`/`deleteOldRuns`, and saved flow storage `saveFlow`/`updateFlow`/`getFlow`/`listFlows`/`deleteFlow`). Never reintroduce `workflow-engine`.
13. **Flow Engine Product Vision & Two-Layer Base Nodes Philosophy (`n8n`-Grade Core + AI Generation Layer):**
    `flow-engine` is a **full general-purpose `n8n`-grade workflow automation engine** at its foundation, with **AI generation & Workspace nodes/workflows layered cleanly on top** (not an AI-only pipeline runner). All built-in nodes inside `src/systems/flow-engine/internal/nodes/` are atomic Base Nodes (`layer: "base"`) organized into two clear layers:
    - **Layer 1 — General-Purpose `n8n`-Grade Automation Core (100% `n8n` Parity):** Preserve full `n8n` semantics in the runtime (per-item execution, paired-item expressions, sub-workflows via `core.subflow_trigger@1`/`core.execute_flow@1`, bounded loops via `core.loop@1`, node-level `onError`/`retryOnFail`/`alwaysOutputData`/`executeOnce`/`disabled`) and keep every core automation node (`core.if`, `core.switch`, `core.set`, `core.merge`, `core.filter`, `core.split_out`, `core.aggregate`, `core.sort`, `core.limit`, `core.remove_duplicates`, `core.stop_and_error`, `core.text`) faithful to `n8n`'s full modes and options. Extend general automation features toward `n8n` parity; never strip standard `n8n` capabilities to narrow the engine down to AI media only.
    - **Layer 2 — Composable AI Generation & Workspace Extension Layer (Workflow-First, Single Model Runner):** Keep model execution unified behind ONE universal schema-driven runner (`models.run@1`, paired with `models.schema@1` for dynamic capability inspection), minimal `ai.llm@1` (plain LLM call only; safety/domain checks live in workflow `core.if`/`core.switch` + `core.stop_and_error`), `core.prepare_prompt@1`, and Workspace I/O (`workspace.resolve_media@1`, `workspace.save_media@1` with open named `slots`). Build every AI/media feature — image, video, upscaling, frame workflows, editing, multi-step pipelines — as reusable declarative Platform Flows (`trust: "platform"`) composed from Layer 1 `n8n` nodes + `models.run@1`, never as per-feature wrapper Base Nodes.
    - **Open node & model access + clean peer boundaries:** all built-in `flow-engine` nodes and models are directly usable like `n8n` (no `visibility: "system"`, `allowSystemNodes`, or `FlowForbiddenNodeError` runtime gating; DB `public.flows.trust` row-ownership isolation stays in `FlowStoreService`). Workspace nodes invoke existing separate `#workspace/tools` tools through injected `ctx.workspace` ports wired in `src/container.js` without bloating peer systems with node-specific wrappers.
14. **Flow Engine Anti-Bloat Engineering Rules (`Rule R22`):**
    1. Import object/path/prototype helpers exclusively from `internal/schema/objectUtils.js` and DB cursor helpers from `internal/db/cursorUtils.js` (enforced mechanically by `Rule R22`).
    2. Never add ad-hoc top-level `nodeDef` flags (`NodeRegistry` enforces the closed 7-hook contract + `description.defaultTimeoutMs` at boot).
    3. Use a single-schema factory for static and runtime node validation (never hand-write imperative Zod mirrors in `subflowRefExtractor`).
    4. Never duplicate sync/async traversal walkers when callers are `async`.
    5. Delete superseded internal paths, repository methods, test stubs, and workflow workarounds in the same PR.
    6. Fix the engine primitive instead of adding workaround nodes to `scripts/flows/*.flow.json`; keep new node files under ~450 LOC, functions under ~120 LOC, and new tests concise and high-signal.

---

## 4. Test Architecture (Boundary TDD — `tests/`)

Tests mirror `src/` 1:1. Never create flat micro-ticket test files or `fs.readFileSync` source-inspection tests:
- `tests/architecture/` — Tests for `scripts/arch-check.cjs` (`archRules.test.js`), OpenAPI/Postman parity (`openapiDocsAndPostman.test.js`), and DI/route table audits (`containerAndRoutesAudit.test.js`).
- `tests/shared/` — Tests for `#shared` and `#shared/redis` (`sharedKernel.test.js`).
- `tests/systems/{flow-engine,models,billing,identity,workspace}/` — Consolidated behavioral & boundary tests importing from `#<system>/tools` and `#<system>/api` (`Rule R20`).
- `tests/helpers/` — Shared test doubles (`flowEngineFakes.js`, `inMemoryWalletService.js`, `inMemoryWorkspaceFake.js`).

---

## 5. Mandatory Verification Commands (Run Before Finishing Any Task)

Every agent must run and pass the full quality gate before committing or completing a task:

```bash
npm run arch              # Runs scripts/arch-check.cjs (Rules R1–R22 + Cycle Detector)
npm run catalog           # Regenerates and verifies docs/agents/service-catalog.md
npm run openapi -- --check # Verifies OpenAPI 3.1 & Postman 100% route parity
node scripts/check-doc-paths.cjs  # Verifies all file paths referenced in markdown docs
npm test                  # Runs the full hermetic test suite
npm run gate              # Runs all of the above + secrets scan in one command
```

---

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`jihedchaabani4-cloud/openArtServerAPI`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role triage label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`docs/agents/GLOSSARY.md` + `docs/adr/`). See `docs/agents/domain.md`.
