# apiOpenArt — Strict Architecture Rules (`R1`–`R22`) & Operational Protocols

> **Canonical Location:** `docs/architecture/ARCHITECTURE_RULES.md`  
> **Mechanical Enforcer:** `scripts/arch-check.cjs` + `scripts/gate.cjs`  
> **Baseline Policy:** `arch-baseline.json` must remain `{}` (`0` tolerated violations).

---

## 1. Automated Rules Enforced by `scripts/arch-check.cjs` (`R1`–`R22`)

| Rule ID | Rule Name | Exact Requirement & What Fails the Build |
| :--- | :--- | :--- |
| **R1** | **No Controller -> DB Direct Access** | Controllers (`internal/(<module>/)?controllers/*` and `public/api.js`) must never import repositories (`internal/(<module>/)?db/*`) or database clients directly. Controllers must call `internal/(<module>/)?services/*`. |
| **R2** | **No Raw `console.*` in Production Code** | `console.log`, `console.warn`, `console.error`, and `console.info` are forbidden in `src/`. Always use structured Pino logging via `createLogger()` from `#shared`. |
| **R3** | **No Direct `process.env` Reads** | Reading `process.env.*` directly is forbidden outside `src/shared/config/env.js`. Always import validated configuration from `#shared`. |
| **R4** | **No Cross-Domain Internal Imports** | Domain services in one system must never import internal services or models of another system directly (`MediaUploadService.js` stays generic). |
| **R5** | **Strict Data & Table Ownership** | A repository in `src/systems/<A>/internal/(<module>/)?db/` may only query tables owned by System `<A>` (and its own peer module). Cross-system data access must go through `#<B>/tools`. |
| **R6** | **Acyclic Dependency Direction & Migration Security** | Foundation systems (`identity`, `billing`, `workspace`, `models`, `workflow-engine`) must never import product orchestration systems (`generation`), and `SECURITY DEFINER` SQL migrations must `REVOKE FROM PUBLIC, anon, authenticated`. |
| **R7** | **Explicit Confirmation Checks & Typed Errors** | Confirmation checks in media/upload/storage/rollback/cleanup must use explicit `=== true` (never `!== false`), and services must throw typed `AppError` subclasses defined in `internal/errors.js`. |
| **R8** | **No Dynamic `require()` in Services & Error Hierarchy** | Services must inject dependencies instead of calling `require()` inside methods, and every system defines its error classes in `src/systems/<system>/internal/errors.js` extending `AppError` from `#shared`. |
| **R9** | **Service Ownership Header (`@owns`)** | Every `*Service.js` file must declare an `@owns` header line specifying the system and domain responsibility it owns. |
| **R10** | **Sacred `internal/` Ingress Boundary & Workspace 7-Module DAG** | Outside `src/systems/<system>/`, no file may import anything from `src/systems/<system>/internal/**`. External callers may only import `#<system>/api`, `#<system>/tools`, `#shared`, or `#shared/redis` (except inside `workflow-engine` and `workspace`, where `#shared/redis` is forbidden). Inside `src/systems/workspace/`, the 7 stratified peer modules obey a strict 5-layer DAG (`media` L0 ← `projects` L1 ← `{folders, characters, elements}` L2 ← `assets` L3 ← `trash` L4): peer modules may import ONLY leaf root files (`src/systems/workspace/internal/errors.js`, `src/systems/workspace/internal/ownership.js`) and allowed lower-layer `internal/<mod>/tools.js` — never deep subpaths and never root aggregators (`bootstrap.js`, `ownershipResolvers.js`, `httpAuth.js`). Root aggregators and `src/systems/workspace/public/tools.js` may only import root files and `internal/<mod>/tools.js` (enforced via `isWorkspaceInternalViolation` in `scripts/arch-check.cjs`). |
| **R11** | **No Self-Public Barrel Import** | Files inside `src/systems/<system>/internal/**` must never import from their own system's `public/api.js` or `public/tools.js` (prevents internal-to-barrel circular loops). |
| **R12** | **Database & Storage SDK Confinement** | `@supabase/supabase-js` and `#shared/db/supabase.js` may **only** be imported inside `src/shared/db/supabase.js`, `src/systems/*/internal/(<module>/)?db/**`, and `src/systems/*/internal/(<module>/)?storage/**` (nested `<module>` excludes standard non-module folders `services`, `controllers`, `db`, `storage`, `ingestion`, `workers`, `middleware`). |
| **R13** | **Express & Web Framework Confinement** | `express`, `multer`, and `cookie-parser` may only be imported inside `index.js`, `src/api/**`, `src/systems/*/public/api.js`, and `src/systems/*/internal/(<module>/)?middleware/**` (with HTTP `req`/`res` handling additionally confined to `src/systems/*/internal/(<module>/)?controllers/**`). Never import web frameworks or pass `req`/`res` into `public/tools.js`, `internal/<module>/tools.js`, or `internal/(<module>/)?services/**`. |
| **R14** | **Zero Static or Dynamic Import Cycles** | Tarjan's Strongly Connected Components (SCC) detector scans all static and dynamic `import`/`require` edges across `src/` (both file-level and system-level). Any cycle fails the build immediately. |
| **R15** | **Strict `package.json` `#imports` Gateways** | Every entry in `package.json#imports` must map cleanly to `#shared`, `#shared/redis`, `#shared/db/supabase.js`, or `./src/systems/<system>/public/{api,tools}.js` across the 5 active systems (`models`, `billing`, `workspace`, `identity`, `flow-engine`). Wildcard aliases exposing `internal/` are forbidden. |
| **R16** | **Zero Outbound Legacy Imports** | Files inside `src/systems/<system>/**` may only import from their own folder, `#shared`, `#shared/redis` (except `workspace`), `#<other_system>/tools`, `#<other_system>/api`, or npm packages. Importing from outside paths is forbidden. |
| **R17** | **Canonical Directory Lock** | No top-level code directories (`controllers/`, `routes/`, `lib/`, `middleware/`, `services/`, `utils/`) or unauthorized `src/` subdirectories (`src/domain/`, `src/platform/`, `src/db/`, `src/models/`, `src/v2/`, `src/use-cases/`, `src/infrastructure/`, `src/runtime/`, `src/errors/`, `src/config/`, `src/queue/`, `src/workers/`) may exist. All code in `src/` must reside in `src/api/`, `src/shared/`, `src/systems/`, or `src/container.js`. |
| **R18** | **Retired Legacy `workflow-engine` Allowlist** | Retained in `scripts/arch-check.cjs` as a guardrail against reintroducing an impure `workflow-engine`; legacy `workflow-engine` and `generation` have been permanently removed in favor of `flow-engine`. |
| **R19** | **Standalone `workspace` Closed Allowlist (`ADR-0019`)** | Enforces a closed positive import allowlist inside `src/systems/workspace/**`: permits ONLY `node:*`, intra-system relative paths (governed by `R10`/`R11`/`R14`), `#shared`, `#shared/db/supabase.js` (strictly inside `internal/<mod>/db/**`), `express` (strictly inside `public/api.js`), `multer` (strictly inside `internal/media/middleware/**`), and `sharp` (strictly inside `internal/media/{ingestion,services}/**`). Zero `#identity/*`, `#models/*`, `#billing/*`, `#flow-engine/*`, `#shared/redis`, or AI/queue SDKs. |
| **R20** | **Public-Seam-Only System Tests (`ADR-0020`)** | Active `tests/systems/<system>/**` suites must import only `#<system>/api`, `#<system>/tools`, `#shared`, and `tests/helpers/*` (zero `internal/**`, `src/container.js`, `fs.readFileSync`, or `process.exit`). |
| **R21** | **Isolated Tools-Only `flow-engine` Purity & DB Boundary (`ADR-0021`)** | Forbids `public/api.js`, `internal/controllers/**`, `internal/middleware/**`, `express`, and static peer-system imports anywhere inside `src/systems/flow-engine/**`; keeps `internal/{schema,core,nodes}/**` 100% pure (zero Redis/BullMQ/Supabase); confines `internal/db/**` imports strictly to `RunHistoryService.js`, `FlowStoreService.js`, and `public/tools.js`. |
| **R22** | **`flow-engine` Anti-Bloat Canonical Leaf Guardrail** | Forbids duplicating object/path/prototype helpers (`isPlainObject`, `setOwnProp`, `assertSafeKey`, `deepFreeze`, `sanitizeValueRecursive`, `parseFieldPath`, `getByPath`, `setByPath`, `deleteByPath`, or `new Set(["__proto__", ...])`) outside `src/systems/flow-engine/internal/schema/objectUtils.js`, and forbids duplicating DB cursor helpers (`normalizeCursorTimestamp`, `assertValidTimestampCursor`, `STRICT_ISO_UTC_RE`) outside `src/systems/flow-engine/internal/db/cursorUtils.js`. |

---

## 2. How to Write a New Service or Feature (Step-by-Step Rules)

### A. Rules for `internal/(<module>/)?services/`
1. **Single Responsibility:** Each service file handles one coherent domain concern (e.g., `WalletService.js`, `FolderService.js`, `FlowManagerService.js`).
2. **Pure DTO Inputs & Outputs:** Service methods receive plain objects (`{ userId, projectId, name }`) and return plain objects. They never read `req.headers` or call `res.status()`.
3. **Dependency Injection Ready:** Use the system/module `serviceAccessor.js` or constructor injection (`createWorkspaceSystem`, `createFlowEngineSystem`) so unit tests can pass in-memory stubs without mocking globals.
4. **Structured Logging:** Instantiate a module logger via `const logger = createLogger('system:serviceName')` from `#shared`.

### B. Rules for `internal/(<module>/)?controllers/` and `public/api.js`
1. **`public/api.js` is the Router Declaration:** It defines Express routes (`router.get(...)`, `router.post(...)`), attaches auth/validation middlewares, and delegates to functions in `internal/(<module>/)?controllers/`.
2. **`internal/(<module>/)?controllers/` is the HTTP Translator:**
   - Extracts `userId = req.user?.id`.
   - Delegates domain parsing, ownership, and orchestration to `internal/(<module>/)?services/`.
   - Returns standard JSON responses or passes errors to `next(err)`.

### C. Rules for `public/tools.js`
1. **Minimal Public Surface:** Only export functions that another Business System or background worker genuinely needs to call.
2. **DTO-Only Signatures:** Never expose raw Supabase clients or Express middleware internals (except `identity` exporting `requireAuth` / `rateLimit` middlewares and `workspace` exporting `createWorkspaceSystem` / `configureWorkspaceHttpAuth`).

---

## 3. Flow Engine Intake, Queue Dispatch & Worker Lifecycle Protocol (`ADR-0021` / `ADR-0022`)

Every Flow run executed by `src/systems/flow-engine/` obeys a strict separation between backend intake and dedicated worker execution:

### Phase 1: Backend Intake & Queue Dispatch (`#flow-engine/tools` -> `FlowManagerService.js`)
1. **Validate, Preload & Snapshot:** `validateFlow` / `addJob` parses Flow Document v1 via Zod, validates all node types against the strict 7-hook `NodeRegistry` (all nodes & models are open/directly usable like `n8n`), rejects cycles, duplicate edges, invalid port bounds, and forward expression references, recursively RAM-preloads saved subflows via `walkSubflowBundle`, and freezes a start-time `structuredClone` snapshot.
2. **Dual-Layer Idempotency & Live Status:** Checks Redis (`ActiveRunsStore.js`) and `public.flow_runs` (`RunHistoryService.js`) for duplicate `(userId, idempotencyKey)`, writes a lightweight Redis Hash (`EXPIRE`), inserts a `pending` row, and enqueues `{ runId, userId, snapshot, preloadedSubflows, input }` into BullMQ `flow-runs` (`attempts: 1`, `removeOnComplete: true`, `removeOnFail: true`).
3. **Compensation on Enqueue Failure:** Conditionally releases the idempotency key (`releaseIdempotency` compare-and-delete with `runId`), deletes the Redis live key, and marks the pending row `failed` cleanly.

### Phase 2: Dedicated Worker Execution (`flow-worker.js` -> `consumeJobs()`)
1. **Fresh Isolated Executor Per Run:** `flow-worker.js` consumes BullMQ `flow-runs` (`concurrency: 3–6`, `maxStalledCount: 0` — never replays crashed runs), polls cross-process cancel flags while active, and spawns a fresh `FlowExecutor` per run (default `perItem` execution, native fan-in, strict empty-port skipping) with intermediate `runData` held strictly in Worker RAM and cleared 100% in `finally`.
2. **Single-Flush History & Stuck-Run Recovery:** `FlowExecutor` records compact `<= 64 KB` `final_output` and `node_summaries` (zero prompts/inputs/intermediates) in a single atomic `finishRun` call with 3 inline transient retries before deleting the Redis live status key (preserving a 7200s zero-output terminal fallback on DB outage); `StuckRunSweeperService.js` reconciles terminal live runs, sweeps stuck `running` runs past 30 minutes with `currentNode` forensics, and sweeps orphaned `pending` zombies past 60 minutes with BullMQ liveness checks.
