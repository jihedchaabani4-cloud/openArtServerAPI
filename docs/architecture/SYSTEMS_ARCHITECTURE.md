# apiOpenArt — Business Systems & Internal Services Reference (`SYSTEMS_ARCHITECTURE.md`)

> **Canonical Location:** `docs/architecture/SYSTEMS_ARCHITECTURE.md`  
> **Architecture:** 5 Self-Contained Business Systems + 1 Segmented Shared Technical Kernel (`#shared` & `#shared/redis`) + 1 Main API Router (`src/api/`).

---

## 1. How a Business System Is Structured

Every Business System inside `src/systems/<system>/` is a strict black box. It owns its HTTP controllers (if HTTP-facing), domain services, database repositories (if DB-backed), and errors inside one folder.

### Standard Internal Layers Inside Every System
1. **`public/api.js` (Web Gateway — HTTP-facing systems only):**
   - Exports the Express `Router` mounted by `src/api/v1/routes.js`.
   - Wires route paths and middlewares (`requireAuth`, rate limiters, upload guards) to handlers in `internal/(<module>/)?controllers/`.
2. **`public/tools.js` (System Tools Interface):**
   - Exports pure async functions / DTO factories that accept and return plain JSON-serializable DTOs.
   - This is the **only** file other Business Systems may import (via `#<system>/tools`).
3. **`internal/(<module>/)?controllers/`:**
   - Extracts HTTP inputs (`req.body`, `req.params`, `req.query`, `req.user.id`), invokes `internal/(<module>/)?services/`, and formats the HTTP response (`res.status(...).json(...)`).
   - Contains **zero** SQL/Supabase queries and **zero** duplicated domain rules.
4. **`internal/(<module>/)?services/`:**
   - Contains the core business logic, domain orchestration, and `serviceAccessor.js` (for dependency injection in tests and runtime).
   - Calls `internal/(<module>/)?db/` repositories for own data, and `#<other_system>/tools` for external system actions.
5. **`internal/(<module>/)?db/`:**
   - Contains `<system>Client.js` (isolated database client wrapper) and the system's Repository classes.
   - **Exclusive Table Ownership:** Only repositories in this folder may read or write the database tables owned by this system/module.
6. **`internal/errors.js`:**
   - Single consolidated file defining all domain errors for the system (extending `AppError` from `#shared`).

---

## 2. Detailed Specification of the 5 Business Systems

*(Legacy `generation` and `workflow-engine` systems have been permanently removed; all flow and generation orchestration now builds exclusively on `src/systems/flow-engine/`.)*

### System 1: Models Management (`src/systems/models/`)
- **Import Aliases:** `#models/api`, `#models/tools`
- **Role:** Standalone, pure black-box registry and unified execution adapter for all AI models (LLM, Vision, image, video), input schemas, conditional parameter rules, model pricing calculation, and external AI providers (`fal`, `google`, `higgsfield`, `ltx`, `runway`). Zero database or Redis dependencies.
- **Directory Structure & Internal Services:**
  - `public/api.js`: Mounts public read-only `/v1/models/*` catalog, Draft 2020-12 JSON Schema, and price estimation endpoints plus `v1OpenApiRoutes`.
  - `public/tools.js`: Sealed **12-export** surface exposing `getModelConfig`, `getCatalog`, `getModelSchema`, `calculateCost`, `validateModelInputs`, unified **`runModel`** (replaces removed `executeLLM` and `executeGeneration` across every model domain), `reloadRegistry`, and the 5 canonical `Models*Error` classes.
  - `internal/controllers/`: `modelsController.js`.
  - `internal/services/`: `catalogQueries.js`, `catalogPresentation.js`, `credentialResolver.js`.
  - `internal/registry/`: `modelRegistry.js`, `bindingResolver.js`.
  - `internal/execution/` & `internal/mapping/` & `internal/schema/` & `internal/pricing/`: `modelRunner.js`, `runtimeExecutor.js`, `circuitBreaker.js`, `idempotencyStore.js`, `errorNormalizer.js`, `parameterMapper.js`, `outputValidator.js`, `schemaValidator.js`, `conditionalRules.js`, `pricingEngine.js`, `jsonSchemaMapper.js`.
  - `internal/runtime/`: Provider adapters (`fal/`, `google/`, `higgsfield/`, `ltx/`, `runway/`, `adapters/`), `providerRuntimeRegistry.js`, `sseStreamReader.js`.
  - `internal/manifests/`: JSON model & provider manifests (`manifests/`).
  - `internal/errors.js`: Unified model, binding, validation, and provider errors (`ModelsError`, `ModelsValidationError`, `ModelsNotFoundError`, `ModelsConfigurationError`, `ModelsProviderError`).
- **Owned Database Tables:** None (config-driven via JSON manifests).

---

### System 2: Billing & Wallet (`src/systems/billing/`) — Dormant (`ADR-0018`)
- **Import Aliases:** `#billing/api`, `#billing/tools`
- **Role:** Standalone financial ledger (wallets, credit packages, two-phase credit holds, checkout, webhooks). Intentionally kept intact and tested in isolation, but completely unwired from HTTP routes, `src/container.js`, `identity`, `workspace`, and `flow-engine` per `docs/adr/0018-v1-domain-consolidation-and-dormant-billing.md`.
- **Directory Structure & Internal Services:**
  - `public/api.js`: Sealed `/v1/wallet` (`walletRouter`) and `/v1/billing` (`billingRouter`) gateways (not mounted while dormant).
  - `public/tools.js`: Sealed surface exposing `getCreditBalance`, `reserveCredits`, `settleCredits`, `rollbackCredits`, `extendHold`, `addCredits`, `listTransactions`, `listCreditPackages`, `configureBilling`, `createWalletService`, `createFailedOpsService`, `runReservationReaper`, and canonical `Billing*Error` / `WalletError` classes.
  - `internal/controllers/`: `walletController.js`, `paymentsController.js`, `payments/`.
  - `internal/services/`: `WalletService.js`, `ReservationReaperService.js`, `FailedOpsService.js`, `serviceAccessor.js`.
  - `internal/db/`: `billingClient.js`, `billingRepositoryFactory.js`, `WalletRepository.js`, `TransactionRepository.js`, `CreditPackageRepository.js`, `FailedOpsRepository.js`, `UsageEventRepository.js`.
  - `internal/errors.js`: `BillingError`, `BillingValidationError`, `BillingNotFoundError`, `BillingInsufficientFundsError`, `BillingConflictError`, `BillingConfigurationError`, `WalletError`.
- **Owned Database Tables:** `wallets`, `credit_transactions`, `credit_reservations`, `credit_packages`, `failed_billing_ops`, `usage_events`.

---

### System 3: Workspace — Data, Media & Organization (`src/systems/workspace/`) — Standalone Portable (`ADR-0019`, `Rule R19`)
- **Import Aliases:** `#workspace/api`, `#workspace/tools`
- **Role:** Unified standalone-portable owner of all raw media, cloud storage, media-bearing domain entities (`assets`, `characters`, `elements`), and workspace organization (`projects`, `folders`, `trash`). Mechanically isolated from all peer systems (`#identity/*`, `#models/*`, `#generation/*`, `#billing/*`, `#workflow-engine/*`) and `#shared/redis` by **Rule R19** (`docs/adr/0019-unified-standalone-workspace-system.md`).
- **7-Module 5-Layer Internal Black-Box DAG (`Rule R10`):**
  - `media` (Layer 0 — leaf: imports 0 sibling modules)
  - `projects` (Layer 1 — imports `src/systems/workspace/internal/media/tools.js` only)
  - `folders`, `characters`, `elements` (Layer 2 — isolated from each other; import `media/tools.js` + `projects/tools.js` only)
  - `assets` (Layer 3 — imports `media/tools.js`, `projects/tools.js`, `folders/tools.js` only)
  - `trash` (Layer 4 — imports `media/tools.js`, `projects/tools.js`, `assets/tools.js` only)
  - Peer modules may import ONLY leaf root files (`src/systems/workspace/internal/errors.js`, `src/systems/workspace/internal/ownership.js`) and lower-layer `internal/<mod>/tools.js`. Root aggregators (`src/systems/workspace/internal/bootstrap.js`, `src/systems/workspace/internal/ownershipResolvers.js`) and `src/systems/workspace/public/tools.js` may only import root files and `internal/<mod>/tools.js`.
- **Directory Structure & Internal Peer Modules:**
  - `public/api.js`: Sealed `/v1` HTTP gateway exposing all 7 routers (`projectsRouter`, `foldersRouter`, `trashRouter`, `mediaRouter`, `assetsRouter`, `charactersRouter`, `elementsRouter`), `createUploadMiddleware`, and `v1OpenApiRoutes` — delegating auth/rate-limiting lazily via `src/systems/workspace/internal/httpAuth.js`.
  - `public/tools.js`: Sealed composition barrel over `createWorkspaceSystem`, `createWorkspaceOwnershipResolvers`, the 7 peer `tools.js` entrypoints (`src/systems/workspace/internal/media/tools.js`, `src/systems/workspace/internal/projects/tools.js`, `src/systems/workspace/internal/folders/tools.js`, `src/systems/workspace/internal/characters/tools.js`, `src/systems/workspace/internal/elements/tools.js`, `src/systems/workspace/internal/assets/tools.js`, `src/systems/workspace/internal/trash/tools.js`), and `src/systems/workspace/internal/errors.js`.
  - `internal/bootstrap.js`: Encapsulated `createWorkspaceSystem({ auth, runModel, storageService, db })` wiring factory.
  - `internal/ownership.js` & `internal/ownershipResolvers.js`: Leaf ownership port + 7-table ownership resolver factory (delegates to host `auth.assertOwns` in `apiOpenArt`, auto-falls back to built-in resolvers in standalone hosts).
  - `internal/httpAuth.js`: Named lazy `requireAuth` & cached `rateLimit(policy)` wrappers (fail-closed `500` when unwired).
  - `internal/media/` (Layer 0): Pure entity-agnostic media module (`MediaRepository`, `MediaService`, `MediaLifecycleService`, `MediaUploadService`, `storage/`, `ingestion/`, `middleware/uploadMiddleware.js`, `controllers/mediaController.js`, `schemas.js`).
  - `internal/projects/` (Layer 1): User projects + auto-provisioned protected default project (`projectClient.js`, `ProjectRepository.js`, `ProjectService.js`, `controllers/projectsController.js`, `schemas.js`).
  - `internal/folders/` (Layer 2): Cycle-safe hierarchical folder trees + read-only `createFolderQueryPort` (`folderClient.js`, `FolderRepository.js`, `FolderService.js`, `folderTree.js`, `folderQuery.js`, `controllers/foldersController.js`, `schemas.js`).
  - `internal/characters/` (Layer 2): Standalone AI characters with pure typed-relation media (`character_media.role IN ('sheet', 'detail')`, `createCharacterSheetPlaceholderAtomic`, `policies.js`, `characterClient.js`, `CharacterRepository.js`, `CharacterMediaRepository.js`, `CharacterService.js`, `CharacterMediaService.js`, `controllers/characterController.js`, `schemas.js`).
  - `internal/elements/` (Layer 2): Standalone visual reference elements (flat max-6 `is_cover`-only media, optional injected Vision LLM via `ElementAnalysisService`, `policies.js`, `elementUploadGuard.js`, `elementClient.js`, `ElementRepository.js`, `ElementMediaRepository.js`, `ElementService.js`, `ElementMediaService.js`, `controllers/elementController.js`, `schemas.js`).
  - `internal/assets/` (Layer 3): Versioned asset containers & `asset_media` lifecycle (`assetClient.js`, `AssetRepository.js`, `AssetMediaRepository.js`, `AssetService.js`, `AssetMediaService.js`, `AssetMediaAttachmentService.js`, `AssetMediaDeletionService.js`, `AssetAuthorizationService.js`, `controllers/assetsController.js`, `schemas.js`).
  - `internal/trash/` (Layer 4): Asset-only two-stage soft-delete trash/restore lifecycle (`assets.deleted_at`; zero owned DB tables; `TrashService.js`, `controllers/trashController.js`, `schemas.js`).
  - `internal/errors.js`: Unified `WorkspaceError`, `FolderError`, `MediaError`, `StorageError`, `ValidationError`, `UploadError`, and `QuotaError` hierarchy.
- **Owned Database Tables:** `media`, `project`, `folders`, `assets`, `asset_media`, `characters`, `character_media`, `elements`, `element_media`.

---

### System 4: Identity & Security (`src/systems/identity/`)
- **Import Aliases:** `#identity/api`, `#identity/tools`
- **Role:** Authentication (Email, Google OAuth, Microsoft OAuth), HTTP-only session cookies, rate limiting, and fail-closed resource ownership verification (`assertOwns`).
- **Directory Structure & Internal Services:**
  - `public/api.js`: Mounts `/v1/auth/*` via `authRouter` and exports `v1OpenApiRoutes`.
  - `public/tools.js`: Sealed surface exposing `requireAuth`, `rateLimit`, `walletRateLimit`, `assertOwns`, `assertOwnsAny`, `toMediaIdList`, `getAuthUserById`, `configureIdentityHooks`, `configureOwnershipResolvers`, and canonical `Identity*Error` classes.
  - `internal/controllers/`: `authController.js`.
  - `internal/services/`: `AuthService.js`, `OAuthService.js`, `OwnershipService.js`, `cookies.js`, `jwtVerifier.js`, `secretComparison.js`.
  - `internal/middleware/`: `auth.js`, `rateLimit.js`, `walletRateLimit.js`.
  - `internal/db/`: `authClient.js`.
  - `internal/errors.js`: `IdentityError`, `IdentityAuthenticationError`, `IdentityForbiddenError`, `IdentityNotFoundError`, `IdentityValidationError`.
- **Owned Database Tables:** Supabase `auth.users`.

---

### System 5: Flow Engine (`src/systems/flow-engine/`) — Active Next-Gen Engine (`ADR-0021`, `ADR-0022`, `ADR-0023`, `ADR-0024`, `Rule R21`)
- **Import Aliases:** `#flow-engine/tools` *(tools-only system — zero `public/api.js`, zero Express/HTTP)*
- **Dedicated Worker Process:** `flow-worker.js` (`npm run start:flow-worker` / `dev:flow-worker`) consumes BullMQ `flow-runs` via `consumeJobs` and executes every job through the sole base `runFlow` tool.
- **Role:** Clean-room, transport-agnostic, **full general-purpose `n8n`-grade workflow automation engine** at its core, extended with a **composable AI generation & Workspace layer** on top (replacing legacy `workflow-engine`). Exposes flat, general capability tools without caller-role buckets: base single-run (`listNodeTypes`, `validateFlow`, `runFlow` — sole execution tool), optional multi-job Redis queue (`addJob`, `consumeJobs`, `getStatus`, `cancelRun`), run history (`getRun`, `listRuns`, `deleteOldRuns`), and saved flow storage (`saveFlow`, `updateFlow`, `getFlow`, `listFlows`, `deleteFlow`).
- **Two-Layer Design (Product Direction):**
  - **Layer 1 — Full `n8n`-Grade Automation Core:** General-purpose runtime (`FlowExecutor`, `expressionResolver`, sub-workflows, bounded loops, per-item execution, paired-item lookup, node-level `onError`/`retryOnFail`/`alwaysOutputData`/`executeOnce`/`disabled`) plus 100% `n8n`-parity core automation Base Nodes (`core.if`, `core.switch`, `core.set`, `core.merge`, `core.filter`, `core.split_out`, `core.aggregate`, `core.sort`, `core.limit`, `core.remove_duplicates`, `core.stop_and_error`, `core.subflow_trigger`, `core.execute_flow`, `core.loop`, `core.text`). Built to support any general workflow automation, preserving `n8n`'s full modes and options.
  - **Layer 2 — AI Generation & Workspace Extension Layer (Workflow-First, Single Model Runner):** Uses ONE universal schema-driven model runner (`models.run@1`, paired with `models.schema@1`), minimal `ai.llm@1`, `core.prepare_prompt@1`, and Workspace I/O (`workspace.resolve_media@1`, `workspace.save_media@1`). Every AI/media feature (image, video, upscaling, frame pipelines, editing, multi-step flows) is composed as a reusable declarative Platform Flow (`trust: "platform"`) on top of Layer 1 `n8n` nodes + `models.run@1` rather than per-feature wrapper Base Nodes; domain/safety policies live in workflow graphs (`core.if`/`core.switch` + `core.stop_and_error`), never hardcoded inside generic AI nodes.
- **Directory Structure & Internal Modules:**
  - `public/tools.js`: Sealed **25-export** flat surface exposing `createFlowEngineSystem` (lazily wiring `SupabaseFlowStoreRepository` + `FlowStoreService.loadFlowForExecution` as default `flowLoader`), top-level tools (`listNodeTypes`, `validateFlow`, `runFlow`, `addJob`, `consumeJobs`, `getStatus`, `cancelRun`, `getRun`, `listRuns`, `deleteOldRuns`, `saveFlow`, `updateFlow`, `getFlow`, `listFlows`, `deleteFlow`), and typed `Flow*Error` classes/helpers.
  - `internal/schema/`: `objectUtils.js` (canonical 7-key prototype-safe object validation, depth-bounded sanitization, and dot-path helpers), `flowSchema.js` (strict node schema with `disabled`, `onError`, `alwaysOutputData`, `executeOnce`, `retryOnFail`, `maxTries`, `waitBetweenTries` plus sub-flow bounds), `subflowContract.js` (n8n-aligned sub-workflow input contract schema, validator, and `extractSubflowInputContract` extractor for `passthrough`, `workflowInputs`, and `jsonExample`), `flowValidator.js` (DAG with trigger-first root ordering, n8n-native fan-in support, static port/duplicate-connection/singleton/static-params checks, `literalEnumParams`/`rawParamKeys` checks, expression AST checks), `flowSubflowPreloader.js` (start-time recursive RAM preloader & synchronous DB-free `validatePreloadedSubflows` verifier with cycle-before-depth detection, diamond deduplication, and per-scope trust isolation), `expressionResolver.js` (zero-`eval` recursive descent supporting `$trigger`/`$json`/`$node["id"].json` [true `pairedItem` lineage]/`$input`/`$itemIndex`/`$now`/`$today`, arithmetic/boolean/ternary operators, allowlisted String/Number/Array/`Math`/`$ifEmpty` helpers, integer array indexing, string `.length`, and `??` coalescing).
  - `internal/core/`: `NodeRegistry.js`, `NodeExecutionContext.js` (sealed 12-key context + conditional frozen 13th `ctx.subflow` port ONLY for `usesSubflow: true` nodes), `errorClassifier.js` (error taxonomy, retryability, sub-flow redaction & abort helpers), `pairedItemResolver.js` (true n8n `pairedItem` lineage extraction & backward ancestor BFS), `nodeRunner.js` (single unified per-item/batch node execution pipeline with retries, timeouts, `onError`, `alwaysOutputData`, and `maxOutputItems`), `FlowExecutor.js` (n8n-style dynamic `nodeExecutionStack` + `waitingExecution` scheduler in Worker RAM with native branch fan-in, single-flush `finishRun` persistence, isolated child `FlowExecutor` sub-flow runtime, shared 200-step execution budget, monotonic deadlines, n8n automatic last-executed-terminal-node sub-flow return, and 100% RAM hygiene; zero DB/Redis/BullMQ).
  - `internal/nodes/`: `index.js`, `urlUtils.js` (shared SSRF-safe public HTTP(S) URL validator), `modelNodeUtils.js` (shared model schema resolution, config filtering, and URL extraction), `conditionUtils.js` (shared ReDoS-free n8n-style condition evaluator), `textNode.js` (`core.text@1`), `ifNode.js` (`core.if@1`, `visibility: "public"`, `layer: "base"`, 2-port conditional branching `true`/`false` with pass-through `$json` and automatic inactive-branch skipping in `FlowExecutor`), `switchNode.js` (`core.switch@1`, `visibility: "public"`, `layer: "base"`, n8n v3-style multi-output conditional router with ordered `rules[]`, `fallbackOutput: "none"|"extra"`, and `allMatchingOutputs`), `setNode.js` (`core.set@1`, `visibility: "public"`, `layer: "base"`, n8n v3.5-style Edit Fields / Set supporting `mode: "manual"|"raw"`, dot notation, optional type conversion with `ignoreConversionErrors`, and `includeOtherFields`), `mergeNode.js` (`core.merge@1`, `visibility: "public"`, `layer: "base"`, n8n v3.3-style multi-input Merge supporting `append`, `combine` [`combineByPosition`/`combineByFields` with `keepMatches`/`keepNonMatches`/`enrichInput1`/`enrichInput2`/`keepEverything`, and N-input `combineAll`], and `chooseBranch` via generic engine `allowMultipleInputs` fan-in), `stopAndErrorNode.js` (`core.stop_and_error@1`, `visibility: "public"`, `layer: "base"`, terminal `outputs: []` n8n-style Stop and Error node supporting `errorMessage` and `errorObject` modes and terminating execution with permanent `FlowExecutionError` code `FLOW_STOPPED_WITH_ERROR`), `filterNode.js` (`core.filter@1`, `visibility: "public"`, `layer: "base"`, n8n v2.3-style single-output per-item Filter keeping matching items via `conditionUtils.js` and dropping non-matching items), `splitOutNode.js` (`core.split_out@1`, `visibility: "public"`, `layer: "base"`, n8n v1.1-style Split Out separating array fields into individual items with `noOtherFields`/`allOtherFields`/`selectedOtherFields` and `destinationFieldName`), `aggregateNode.js` (`core.aggregate@1`, `visibility: "public"`, `layer: "base"`, n8n-style Aggregate combining multiple items into one via `aggregateIndividualFields` or `aggregateAllItemData`), `sortNode.js` (`core.sort@1`, `visibility: "public"`, `layer: "base"`, n8n-style Sort supporting multi-field `simple` ascending/descending with `disableDotNotation` and `random` shuffle), `limitNode.js` (`core.limit@1`, `visibility: "public"`, `layer: "base"`, n8n-style Limit keeping `firstItems` or `lastItems` up to `maxItems`), `removeDuplicatesNode.js` (`core.remove_duplicates@1`, `visibility: "public"`, `layer: "base"`, n8n-style Remove Duplicates for current-input deduplication via `allFields`, `allFieldsExcept`, or `selectedFields` with deterministic canonicalization), `subflowTriggerNode.js` (`core.subflow_trigger@1`, `visibility: "public"`, `layer: "base"`, n8n-style Execute Sub-workflow Trigger defining `workflowInputs`, `jsonExample`, or `passthrough` sub-workflow input contracts, updating `$trigger` with validated/defaulted fields, and prioritizing trigger execution first), `executeFlowNode.js` (`core.execute_flow@1`, `visibility: "public"`, `layer: "base"`, n8n-style Execute Sub-workflow supporting `source: "database"|"parameter"`, `mode: "once"|"each"`, and multi-item `workflowInputs` mapping over `ctx.subflow.run` with zero Worker DB I/O), `loopNode.js` (`core.loop@1`, `visibility: "public"`, `layer: "base"`, bounded DAG-safe Sub-Flow Loop supporting `count`, `while`, and `until` modes with carry-over state, live per-iteration `conditions`, `outputMode: "last"|"all"`, and `onMaxIterations: "return"|"error"`, sharing `subflowParamUtils.js` with `executeFlowNode.js`), `modelSchemaNode.js` (`models.schema@1`, `visibility: "public"`, `layer: "base"`, schema-driven model capability inspector reading `getModelSchema`/`getCatalog` from `#models/tools`, enforcing optional `requireActive` and `allowedDomains`, and returning `{ id, displayName, domain, modelStatus, tasks, modalities, requiredInputs, parameterKeys, supports, parameters, status }` for dynamic branching without hardcoding model IDs), `runModelNode.js` (`models.run@1`, `visibility: "public"`, `layer: "base"`, universal schema-driven model runner accepting `model` + SSRF-checked/filtered `config` for any active `#models/tools` model across video, image, upscale, remove_background, and llm domains, returning `{ result, status }`), `llmNode.js` (`ai.llm@1`, calls injected `#models/tools` `runModel`), `preparePromptNode.js` (`core.prepare_prompt@1`, `visibility: "public"`, `layer: "base"`, pure DB-free prompt organizer that resolves inline `<type:id>` tags from `characters[]`/`elements[]`/`media[]`, groups unique URLs into `images[]` (`@image1..N`), `videos[]` (`@video1..M`), and `audio[]` (`@audio1..K`), appends `[Reference Guide]`, and returns `{ prompt, images, videos, audio, status }`), `resolveMediaNode.js` (`workspace.resolve_media@1`, `visibility: "system"`, symmetric IDs-to-data fetcher accepting `references` (`characterIds`, `elementIds`, `mediaIds`, `assetIds`) and open `slots` (`{ [key]: { mediaId } | { assetId } | Array | null }`) via separate `#workspace/tools` getters (`getCharacterPromptContext`, `getElementPromptContext`, `getMediaById`, `getAssetPrimaryMedia`, `assertWorkspaceOwns`) and returning `{ references, slots, status }`), `saveMediaNode.js` (`workspace.save_media@1`, `visibility: "system"`, delegates to injected `#workspace/tools` `saveMedia` port; updates an existing `mediaId` in any status ignoring `projectId`/`folderId`, or creates Asset + Media under required `projectId` and optional `folderId`).
  - `internal/services/`: `ActiveRunsStore.js` (Redis Hash `EXPIRE`), `RunHistoryService.js` (isolated 4-operation CRUD service over `public.flow_runs` + narrow write-only `history` port), `FlowStoreService.js` (isolated CRUD service over `public.flows`, automatic `inputContract` extraction on `saveFlow`/`updateFlow`/`getFlow`, + ADR-0023 `loadFlowForExecution` default `flowLoader`), `FlowManagerService.js` (owns start-time snapshot freezing, `flowId`-based root loading & `flowLoader` sub-flow RAM preloading, idempotency, queue dispatch, and status lookup), `StuckRunSweeperService.js`.
  - `internal/workers/`: `flowWorker.js` (BullMQ `flow-runs`, `concurrency: 3–6`, `attempts: 1`, `maxStalledCount: 0`).
  - `internal/db/`: `cursorUtils.js` (shared keyset cursor timestamp and UUID validation), `flowRunRepository.js` (sole DB owner of `public.flow_runs`) and `flowStoreRepository.js` (sole DB owner of `public.flows`).
  - `internal/errors.js`: Unified `FlowEngineError` subclasses (`FlowValidationError`, `FlowForbiddenNodeError`, `FlowNotFoundError`, `FlowExecutionError`, `FlowTimeoutError`, `FlowInfrastructureError`).
- **Owned Database Tables:** `flow_runs` (history-only; zero prompts, inputs, or intermediate payloads persisted) and `flows` (saved reusable Flow definitions with `user`/`platform` trust isolation).
