# apiOpenArt — Business Systems & Internal Services Reference (`SYSTEMS_ARCHITECTURE.md`)

> **Canonical Location:** `docs/architecture/SYSTEMS_ARCHITECTURE.md`  
> **Architecture:** 7 Self-Contained Business Systems + 1 Segmented Shared Technical Kernel (`#shared` & `#shared/redis`) + 1 Main API Router (`src/api/`).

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

## 2. Detailed Specification of the 7 Business Systems

### System 1: Generation (`src/systems/generation/`)
- **Import Aliases:** `#generation/api`, `#generation/tools`
- **Role:** Unified headless `/v1/generations` API, 1x fail-fast domain intake guards, BullMQ queue dispatching (`workflow-jobs`), and background worker execution delegating DAG runs to System 6 (`#workflow-engine/tools`) as a pure black box. All data entities and storage live in System 4 (`#workspace/api`, `#workspace/tools`). Per `docs/adr/0018-v1-domain-consolidation-and-dormant-billing.md`, System 1 runs completely free of billing/credit coupling while System 3 (`billing`) is dormant.
- **Directory Structure & Internal Services:**
  - `public/api.js`: Sealed gateway exporting `generationsRouter` (`/v1/generations`) and `v1OpenApiRoutes`.
  - `public/tools.js`: Sealed 5-export surface exposing `configureGeneration`, `startGenerationWorker`, `GenerationRepository`, `WorkflowDispatchService`, and `GenerationV1Service`.
  - `internal/controllers/`: `generationsV1Controller.js`.
  - `internal/services/`:
    - `GenerationV1Service.js`: Unified `/v1/generations` intake (including `character_sheet`, image/video generation, and in-place edits), 1x fail-fast ownership gate, edit locks, placeholder persistence via `#workspace/tools` (`createAssetPlaceholderAtomic`, `appendMediaToAsset`, `createCharacterSheetPlaceholderAtomic`), DB idempotency defense-in-depth, and dispatch compensation.
    - `imageEditContract.js`: In-place image edit validation, raw-URL ban, inline entity extraction, and single-source relight/angles prompt templates.
    - `WorkflowDispatchService.js`: Consolidated BullMQ queue producer (`workflow-jobs`) with upfront `#workflow-engine/tools` `verifyInput()` validation and 3-attempt enqueue backoff.
    - `serviceAccessor.js`: DI wiring configured by `src/container.js`.
  - `internal/workers/`: `useCaseWorker.js` (BullMQ consumer spawning one fresh `createWorkflowEngine({ adapters, onFailure })` per job + `createGenerationFailureHandler`) and `worker.js` (starts `useCaseWorker` + 5m stale-placeholder sweeper).
  - `internal/db/`: `generationClient.js`, `GenerationRepository.js`.
- **Owned Database Tables:** `generations` (persists placeholders and assets via System 4 `#workspace/tools`).

---

### System 2: Models Management (`src/systems/models/`)
- **Import Aliases:** `#models/api`, `#models/tools`
- **Role:** Standalone, pure black-box registry and unified execution adapter for all AI models (LLM, Vision, image, video), input schemas, conditional parameter rules, model pricing calculation, and external AI providers (`fal`, `google`, `higgsfield`, `ltx`, `runway`). Zero database or Redis dependencies.
- **Directory Structure & Internal Services:**
  - `public/api.js`: Mounts public read-only `/v1/models/*` catalog, Draft 2020-12 JSON Schema, and price estimation endpoints plus `v1OpenApiRoutes`.
  - `public/tools.js`: Sealed **12-export** surface exposing `getModelConfig`, `getCatalog`, `getModelSchema`, `calculateCost`, `validateModelInputs`, unified **`runModel`** (replaces removed `executeLLM` and `executeGeneration` across every model domain), `reloadRegistry`, and the 5 canonical `Models*Error` classes.
  - `internal/controllers/`: `modelsController.js`.
  - `internal/services/`: `catalogQueries.js`, `catalogPresentation.js`, `credentialResolver.js` (plus legacy unexported `LLMService.js`).
  - `internal/registry/`: `modelRegistry.js`, `bindingResolver.js`.
  - `internal/execution/` & `internal/mapping/` & `internal/schema/` & `internal/pricing/`: `modelRunner.js`, `runtimeExecutor.js`, `circuitBreaker.js`, `idempotencyStore.js`, `errorNormalizer.js`, `parameterMapper.js`, `outputValidator.js`, `schemaValidator.js`, `conditionalRules.js`, `pricingEngine.js`, `jsonSchemaMapper.js`.
  - `internal/runtime/`: Provider adapters (`fal/`, `google/`, `higgsfield/`, `ltx/`, `runway/`, `adapters/`), `providerRuntimeRegistry.js`, `sseStreamReader.js`.
  - `internal/manifests/`: JSON model & provider manifests (`manifests/`).
  - `internal/errors.js`: Unified model, binding, validation, and provider errors (`ModelsError`, `ModelsValidationError`, `ModelsNotFoundError`, `ModelsConfigurationError`, `ModelsProviderError`).
- **Owned Database Tables:** None (config-driven via JSON manifests).

---

### System 3: Billing & Wallet (`src/systems/billing/`) — Dormant (`ADR-0018`)
- **Import Aliases:** `#billing/api`, `#billing/tools`
- **Role:** Standalone financial ledger (wallets, credit packages, two-phase credit holds, checkout, webhooks). Intentionally kept intact and tested in isolation, but completely unwired from HTTP routes, `worker.js`, `src/container.js`, `identity`, `workspace`, and `generation` per `docs/adr/0018-v1-domain-consolidation-and-dormant-billing.md`.
- **Directory Structure & Internal Services:**
  - `public/api.js`: Sealed `/v1/wallet` (`walletRouter`) and `/v1/billing` (`billingRouter`) gateways (not mounted while dormant).
  - `public/tools.js`: Sealed surface exposing `getCreditBalance`, `reserveCredits`, `settleCredits`, `rollbackCredits`, `extendHold`, `addCredits`, `listTransactions`, `listCreditPackages`, `configureBilling`, `createWalletService`, `createFailedOpsService`, `runReservationReaper`, `startWalletWorker`, `stopWalletWorker`, and canonical `Billing*Error` / `WalletError` classes.
  - `internal/controllers/`: `walletController.js`, `paymentsController.js`, `payments/`.
  - `internal/services/`: `WalletService.js`, `ReservationReaperService.js`, `FailedOpsService.js`, `serviceAccessor.js`.
  - `internal/workers/`: `walletQueue.js`, `walletWorker.js`.
  - `internal/db/`: `billingClient.js`, `billingRepositoryFactory.js`, `WalletRepository.js`, `TransactionRepository.js`, `CreditPackageRepository.js`, `FailedOpsRepository.js`, `UsageEventRepository.js`.
  - `internal/errors.js`: `BillingError`, `BillingValidationError`, `BillingNotFoundError`, `BillingInsufficientFundsError`, `BillingConflictError`, `BillingConfigurationError`, `WalletError`.
- **Owned Database Tables:** `wallets`, `credit_transactions`, `credit_reservations`, `credit_packages`, `failed_billing_ops`, `usage_events`.

---

### System 4: Workspace — Data, Media & Organization (`src/systems/workspace/`) — Standalone Portable (`ADR-0019`, `Rule R19`)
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

### System 5: Identity & Security (`src/systems/identity/`)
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

### System 6: Workflow Engine (`src/systems/workflow-engine/`) — DEPRECATED (Planned for Future Removal)
- **Import Aliases:** `#workflow-engine/tools` *(no `public/api.js` — pure internal library system)*
- **Lifecycle Status:** **DEPRECATED — frozen legacy scheduled for future removal.** Do not add new workflow/flow features here; build all new flow execution capabilities inside System 7 (`src/systems/flow-engine/`) and migrate remaining `generation` consumers before deleting System 6.
- **Role:** Legacy standalone, 100% queue-free, Redis-free, DB-free, single-execution DAG runner serving existing `/v1/generations` blueprints. Mechanically protected by `Rule R18`.
- **Directory Structure & Internal Modules:**
  - `public/tools.js`: Sealed **11-export** black-box surface: `verifyInput`, `calculateCost`, `createWorkflowEngine`, `runWorkflow`, `configureWorkflowAdapters`, and the 6 neutral `Workflow*Error` classes.
  - `internal/core/`: `NodeRegistry.js`, `GraphCompiler.js` (instance-scoped `WeakMap` plan cache), `JobExecutionContext.js`, `WorkflowExecutor.js` (reuses engine's `GraphCompiler`), `ExecutionEngine.js` (pure single-execution runner with pre-Wave-1 adapter validation and per-instance/per-run `onSuccess`/`onFailure` hooks).
  - `internal/adapters.js`: Canonical adapter seam (`getCharacterPromptContext`, `getElementPromptContext`, `getMediaById`, `getMediaUrls`, `getAssetPrimaryMedia`, `completeMedia`, `persistExternalMedia`, `assertOwns`, `assertOwnsAny`) wired once in `src/container.js` from `#workspace/tools` and `#identity/tools`, and locked in non-test environments.
  - `internal/nodes/`: `index.js` + 7 pure Base Nodes (`resolveRefsNode.js`, `llmNode.js`, `extractNode.js`, `textTemplateNode.js`, `imageGenerateNode.js`, `videoGenerateNode.js`, `saveMediaNode.js`, `mediaNodeHelpers.js`).
  - `internal/skills/`: `index.js` + 7 active `SKILL.md` skills.
  - `internal/workflows/`: `index.js` + 7 declarative V3 workflow blueprints (`imageGenerationV3.js`, `videoGenerationV3.js`, `characterSheetV3.js`, `imageEditV3.js`, `imageRelightV3.js`, `imageAnglesV3.js`, `imageRemoveBackgroundV3.js`).
  - `internal/errors.js`: `WorkflowEngineError`, `WorkflowValidationError`, `WorkflowCompilationError`, `WorkflowUpstreamError`, `WorkflowNotFoundError`, `WorkflowSafetyError`.
- **Owned Database Tables:** None (100% stateless and DB-free).

---

### System 7: Flow Engine (`src/systems/flow-engine/`) — Active Next-Gen Engine (`ADR-0021`, `ADR-0022`, `Rule R21`)
- **Import Aliases:** `#flow-engine/tools` *(tools-only system — zero `public/api.js`, zero Express/HTTP)*
- **Dedicated Worker Process:** `flow-worker.js` (`npm run start:flow-worker` / `dev:flow-worker`) consumes BullMQ `flow-runs` via `workerTools.startFlowWorker()`.
- **Role:** Clean-room, transport-agnostic, n8n-inspired declarative Flow execution engine replacing legacy `workflow-engine`. Backend callers validate and enqueue via `backendTools` (`validateFlow`, `startRun`, `getStatus`), dedicated workers execute via `workerTools` (`startFlowWorker`, `stopFlowWorker`), and standalone callers can invoke `directTools.runFlowDirect`.
- **Directory Structure & Internal Modules:**
  - `public/tools.js`: Sealed **24-export** surface exposing `createFlowEngineSystem`, top-level delegators (`listNodeTypes`, `validateFlow`, `startRun`, `getStatus`, `getRun`, `listRuns`, `deleteOldRuns`, `startFlowWorker`, `stopFlowWorker`, `runFlowDirect`), 4 frozen role-grouped namespaces (`backendTools`, `historyTools`, `workerTools`, `directTools`), and typed `Flow*Error` classes/helpers.
  - `internal/schema/`: `flowSchema.js`, `flowValidator.js`, `expressionResolver.js` (zero-`eval` recursive descent).
  - `internal/core/`: `NodeRegistry.js`, `NodeExecutionContext.js`, `FlowExecutor.js` (pure Worker-RAM sequential fail-fast execution; zero DB/Redis/BullMQ).
  - `internal/nodes/`: `index.js`, `textNode.js` (`core.text@1`), `llmNode.js` (`ai.llm@1`, calls injected `#models/tools` `runModel`).
  - `internal/services/`: `ActiveRunsStore.js` (Redis Hash `EXPIRE`), `RunHistoryService.js` (isolated 4-operation CRUD service over `public.flow_runs` + narrow write-only `history` port), `FlowManagerService.js`, `StuckRunSweeperService.js`.
  - `internal/workers/`: `flowWorker.js` (BullMQ `flow-runs`, `concurrency: 3–6`, `attempts: 1`, `maxStalledCount: 0`).
  - `internal/db/`: `flowRunRepository.js` (sole DB owner of `public.flow_runs`, imported exclusively by `RunHistoryService`).
  - `internal/errors.js`: Unified `FlowEngineError` subclasses (`FlowValidationError`, `FlowForbiddenNodeError`, `FlowNotFoundError`, `FlowExecutionError`, `FlowTimeoutError`, `FlowInfrastructureError`).
- **Owned Database Tables:** `flow_runs` (history-only; zero prompts, inputs, or intermediate payloads persisted).
