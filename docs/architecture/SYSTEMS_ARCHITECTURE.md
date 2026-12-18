# apiOpenArt — Business Systems & Internal Services Reference (`SYSTEMS_ARCHITECTURE.md`)

> **Canonical Location:** `docs/architecture/SYSTEMS_ARCHITECTURE.md`  
> **Architecture:** 7 Self-Contained Business Systems + 1 Segmented Shared Technical Kernel (`#shared` & `#shared/redis`) + 1 Main API Router (`src/api/`).

---

## 1. How a Business System Is Structured

Every Business System inside `src/systems/<system>/` is a strict black box. It owns its HTTP controllers (if HTTP-facing), domain services, database repositories (if DB-backed), and errors inside one folder.

### Standard Internal Layers Inside Every System
1. **`public/api.js` (Web Gateway — HTTP-facing systems only):**
   - Exports the Express `Router` mounted by `src/api/v1/routes.js`.
   - Wires route paths and middlewares (`requireAuth`, rate limiters, upload guards) to handlers in `internal/controllers/`.
2. **`public/tools.js` (System Tools Interface):**
   - Exports pure async functions / DTO factories that accept and return plain JSON-serializable DTOs.
   - This is the **only** file other Business Systems may import (via `#<system>/tools`).
3. **`internal/controllers/`:**
   - Extracts HTTP inputs (`req.body`, `req.params`, `req.query`, `req.user.id`), invokes `internal/services/`, and formats the HTTP response (`res.status(...).json(...)`).
   - Contains **zero** SQL/Supabase queries and **zero** duplicated domain rules.
4. **`internal/services/`:**
   - Contains the core business logic, domain orchestration, and `serviceAccessor.js` (for dependency injection in tests and runtime).
   - Calls `internal/db/` repositories for own data, and `#<other_system>/tools` for external system actions.
5. **`internal/db/`:**
   - Contains `<system>Client.js` (isolated database client wrapper) and the system's Repository classes.
   - **Exclusive Table Ownership:** Only repositories in this folder may read or write the database tables owned by this system.
6. **`internal/errors.js`:**
   - Single consolidated file defining all domain errors for the system (extending `AppError` from `#shared`).

---

## 2. Detailed Specification of the 7 Business Systems

### System 1: Generation (`src/systems/generation/`)
- **Import Aliases:** `#generation/api`, `#generation/tools`
- **Role:** Unified headless `/v1/generations` API, 1x fail-fast domain intake guards, BullMQ queue dispatching (`workflow-jobs`), and background worker execution delegating DAG runs to System 7 (`#workflow-engine/tools`) as a pure black box. Asset CRUD, repositories, and storage live in System 4 (`#media/api`, `#media/tools`). Per `docs/adr/0018-v1-domain-consolidation-and-dormant-billing.md`, System 1 runs completely free of billing/credit coupling while System 3 (`billing`) is dormant.
- **Directory Structure & Internal Services:**
  - `public/api.js`: Sealed gateway exporting ONLY `generationsRouter` (`/v1/generations`).
  - `public/tools.js`: Sealed 5-export surface exposing `configureGeneration`, `startGenerationWorker`, `GenerationRepository`, `WorkflowDispatchService`, and `GenerationV1Service`.
  - `internal/controllers/`: `generationsV1Controller.js`.
  - `internal/services/`:
    - `GenerationV1Service.js`: Unified `/v1/generations` intake (including `character_sheet`, image/video generation, and in-place edits), 1x fail-fast ownership gate, edit locks, placeholder persistence via `#media/tools`, DB idempotency defense-in-depth, and dispatch compensation.
    - `imageEditContract.js`: In-place image edit validation, raw-URL ban, inline entity extraction, and single-source relight/angles prompt templates.
    - `WorkflowDispatchService.js`: Consolidated BullMQ queue producer (`workflow-jobs`) with upfront `#workflow-engine/tools` `verifyInput()` validation and 3-attempt enqueue backoff.
    - `serviceAccessor.js`: DI wiring configured by `src/container.js`.
  - `internal/workers/`: `useCaseWorker.js` (BullMQ consumer spawning one fresh `createWorkflowEngine({ adapters, onFailure })` per job + `createGenerationFailureHandler`) and `worker.js` (starts `useCaseWorker` + 5m stale-placeholder sweeper).
  - `internal/db/`: `generationClient.js`, `GenerationRepository.js`.
- **Owned Database Tables:** `generations` (persists placeholders and assets via System 4 `#media/tools`).

---

### System 2: Models Management (`src/systems/models/`)
- **Import Aliases:** `#models/api`, `#models/tools`
- **Role:** Standalone, pure black-box registry and execution adapter for all AI models (image, video, LLM), input schemas, conditional parameter rules, model pricing calculation, and external AI providers (WaveSpeed, Google GenAI, LTX, Runway). Zero database or Redis dependencies.
- **Directory Structure & Internal Services:**
  - `public/api.js`: Mounts public read-only `/api/models/*` catalog, schema, and price estimation endpoints.
  - `public/tools.js`: Exposes `getModelConfig`, `getCatalog`, `getModelSchema`, `calculateCost`, `validateModelInputs`, `executeGeneration`, `executeLLM`, `reloadRegistry`, and the 5 canonical `Models*Error` classes.
  - `internal/controllers/`: `modelsController.js`.
  - `internal/services/`: `LLMService.js`, `catalogQueries.js`, `catalogPresentation.js`, `credentialResolver.js`.
  - `internal/registry/`: `modelRegistry.js`, `bindingResolver.js`.
  - `internal/execution/` & `internal/mapping/` & `internal/schema/` & `internal/pricing/`: `modelRunner.js`, `runtimeExecutor.js`, `circuitBreaker.js`, `idempotencyStore.js`, `errorNormalizer.js`, `parameterMapper.js`, `outputValidator.js`, `schemaValidator.js`, `conditionalRules.js`, `pricingEngine.js`.
  - `internal/runtime/`: Provider adapters (`wavespeed/`, `google/`, `ltx/`, `runway/`, `generic/`), `providerRuntimeRegistry.js`, `sseStreamReader.js`.
  - `internal/manifests/`: JSON model & provider manifests (`manifests/`).
  - `internal/errors.js`: Unified model, binding, validation, and provider errors (`ModelsError`, `ModelsValidationError`, `ModelsNotFoundError`, `ModelsConfigurationError`, `ModelsProviderError`).
- **Owned Database Tables:** None (config-driven via JSON manifests).

---

### System 3: Billing & Wallet (`src/systems/billing/`) — Dormant (`ADR-0018`)
- **Import Aliases:** `#billing/api`, `#billing/tools`
- **Role:** Standalone financial ledger (wallets, credit packages, two-phase credit holds, checkout, webhooks). Intentionally kept intact and tested in isolation, but completely unwired from HTTP routes, `worker.js`, `src/container.js`, `identity`, `media`, and `generation` per `docs/adr/0018-v1-domain-consolidation-and-dormant-billing.md`.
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

### System 4: Media, Storage & Media-Bearing Entities (`src/systems/media/`)
- **Import Aliases:** `#media/api`, `#media/tools`
- **Role:** Exclusive owner of raw media files, cloud storage, ingestion/quota policies, and the three isolated media-bearing domain entity modules (`assets`, `characters`, `elements`), organized as **4 equal peer modules** (`media`, `assets`, `characters`, `elements`) under `docs/adr/0012-consolidate-media-bearing-entities-into-media-system.md`, `docs/adr/0013-domain-true-media-relations-and-black-box-delegation.md`, `docs/adr/0014-media-peer-modules-and-media-tools-boundary.md`, and `docs/adr/0015-assets-module-cleanup-and-canonical-asset-naming.md`.
- **Peer-Module Black-Box Isolation (`Rule R10`):** Inside `src/systems/media/internal/`, `assets`, `characters`, and `elements` may import ONLY `src/systems/media/internal/media/tools.js`, `src/systems/media/internal/errors.js`, and their own files — never deep `src/systems/media/internal/media/*` subpaths and never each other; `src/systems/media/internal/media/**` is strictly forbidden from importing any peer module.
- **Directory Structure & Internal Peer Modules:**
  - `public/api.js`: Sealed `/v1` HTTP gateway exposing ONLY `mediaRouter` (`/v1/media`), `assetsRouter` (`/v1/assets`), `charactersRouter` (`/v1/characters`), `elementsRouter` (`/v1/elements`), and `createUploadMiddleware`.
  - `public/tools.js`: Sealed composition barrel composing the 4 peer module `tools.js` entrypoints (`src/systems/media/internal/media/tools.js`, `src/systems/media/internal/assets/tools.js`, `src/systems/media/internal/characters/tools.js`, `src/systems/media/internal/elements/tools.js`) and `src/systems/media/internal/errors.js`.
  - `internal/media/`: Pure entity-agnostic media peer module (owns `public.media`, storage, and ingestion; zero junction-table queries and zero peer-module imports):
    - `tools.js`: Single internal black-box entrypoint consumed by `assets`, `characters`, `elements`, and `public/tools.js`.
    - `controllers/`: `mediaController.js` (`/v1/media`).
    - `middleware/`: `uploadMiddleware.js` (`createUploadMiddleware`, isolated under `Rule R13`).
    - `services/`: `MediaService.js`, `MediaLifecycleService.js` (`sweepStalePlaceholders`), `MediaUploadService.js`, `mediaMetadataResolver.js`, `mediaStatus.js`, `saveTypes.js`, `serviceAccessor.js`.
    - `ingestion/`: `MediaInspector.js` (`sharp`), `MediaMetadataExtractor.js`, `SourcePolicy.js` (SSRF protection), `SourceReader.js`, `SourceResolver.js`, `UploadPolicy.js` (generic presets + `createUploadPolicy` factory), `sizeLimitedStorage.js`.
    - `storage/`: `StorageService.js`, `StoragePathResolver.js`, `storageFactory.js`, `IStorageProvider.js`, `streamUtils.js`, `providers/SupabaseStorageProvider.js`, `providers/InMemoryStorageProvider.js`.
    - `db/`: `mediaClient.js`, `MediaRepository.js` (`public.media` only — pure row CRUD, `reapIfOrphan`, and `failPendingMediaByIds`).
  - `internal/assets/`: Versioned asset containers & asset-media CRUD (`asset_media` preserves `version_number`, `parent_media_id`, `role`, and `is_primary` for version pinning):
    - `tools.js`: Peer-module black-box entrypoint composed by `public/tools.js`.
    - `controllers/`: `assetsController.js` (`/v1/assets`).
    - `services/`: `AssetService.js`, `AssetMediaService.js`, `AssetMediaAttachmentService.js`, `AssetMediaDeletionService.js`, `AssetAuthorizationService.js`, `assetDto.js`, `mediaGuards.js`, `serviceAccessor.js`.
    - `db/`: `assetClient.js`, `AssetRepository.js`, `AssetMediaRepository.js`, `assetMediaRowNormalizers.js`, `assetMediaMemoryStore.js`, `assetMediaLinker.js`, `assetMediaOps.js`, `assetMediaRole.js`.
  - `internal/characters/`: Persistent AI character personas, traits, and pure typed-relation media (`character_media.role IN ('sheet', 'detail')` ONLY, zero `is_primary`, zero queue-dispatch coupling; sheet generation runs exclusively via `POST /v1/generations`):
    - `tools.js`: Peer-module black-box entrypoint composed by `public/tools.js`.
    - `policies.js`: Entity-owned `CHARACTER_SHEET_UPLOAD_POLICY` and `CHARACTER_DETAIL_UPLOAD_POLICY` built via `createUploadPolicy` from `src/systems/media/internal/media/tools.js`.
    - `controllers/`: `characterController.js` (`/v1/characters`).
    - `services/`: `CharacterService.js`, `CharacterMediaService.js`, `characterMediaDto.js`, `serviceAccessor.js`.
    - `db/`: `characterClient.js`, `CharacterRepository.js`, `CharacterMediaRepository.js`.
    - `errors.js`: `CharactersError`, `CharactersValidationError`, `CharactersNotFoundError`, `CharactersConflictError`, `CharactersUnauthorizedError`.
  - `internal/elements/`: Reusable visual reference elements (outfits, props, styles, backgrounds), flat max-6 `is_cover`-only media (`element_media.is_cover` ONLY, zero `role`, zero `is_primary`, no auto-promotion on cover delete), consistency guidelines, and optional synchronous Vision LLM analysis (`POST /v1/elements/:id/analyze`):
    - `tools.js`: Peer-module black-box entrypoint composed by `public/tools.js`.
    - `policies.js`: Entity-owned `ELEMENT_REFERENCE_UPLOAD_POLICY` built via `createUploadPolicy` from `src/systems/media/internal/media/tools.js`.
    - `controllers/`: `elementController.js` (`/v1/elements`).
    - `middleware/`: `elementUploadGuard.js`.
    - `services/`: `ElementService.js`, `ElementMediaService.js`, `ElementAnalysisService.js`, `elementMediaDto.js`, `serviceAccessor.js`.
    - `db/`: `elementClient.js`, `ElementRepository.js`, `ElementMediaRepository.js`.
    - `errors.js`: `ElementsError`, `ElementsValidationError`, `ElementsNotFoundError`, `ElementsConflictError`, `ElementsUnauthorizedError`.
  - `internal/errors.js`: Unified `MediaError` (`AppError`) hierarchy: `MediaError`, `MediaValidationError`, `MediaNotFoundError`, `MediaConflictError`, `MediaStorageError`, `MediaUploadError`, `MediaQuotaError`, `ValidationError`, `UploadError`, `QuotaError` (all extending `MediaError`), plus `StorageError` and `StorageValidationError`.
- **Owned Database Tables:** `media`, `assets`, `asset_media`, `characters`, `character_media`, `elements`, `element_media`.

---

### System 5: Identity & Security (`src/systems/identity/`)
- **Import Aliases:** `#identity/api`, `#identity/tools`
- **Role:** Authentication (Email, Google OAuth, Microsoft OAuth), HTTP-only session cookies, rate limiting, and fail-closed resource ownership verification (`assertOwns`).
- **Directory Structure & Internal Services:**
  - `public/api.js`: Mounts `/api/auth/*` via `authRouter`.
  - `public/tools.js`: Sealed surface exposing `requireAuth`, `rateLimit`, `walletRateLimit`, `assertOwns`, `assertOwnsAny`, `toMediaIdList`, `getAuthUserById`, `configureIdentityHooks`, `configureOwnershipResolvers`, and canonical `Identity*Error` classes.
  - `internal/controllers/`: `authController.js`.
  - `internal/services/`: `AuthService.js`, `OAuthService.js`, `OwnershipService.js`, `cookies.js`, `jwtVerifier.js`, `secretComparison.js`.
  - `internal/middleware/`: `auth.js`, `rateLimit.js`, `walletRateLimit.js`.
  - `internal/db/`: `authClient.js`.
  - `internal/errors.js`: `IdentityError`, `IdentityAuthenticationError`, `IdentityForbiddenError`, `IdentityNotFoundError`, `IdentityValidationError`.
- **Owned Database Tables:** Supabase `auth.users`.

---

### System 6: Workspace (`src/systems/workspace/`)
- **Import Aliases:** `#workspace/api`, `#workspace/tools`
- **Role:** Organizes user projects (with automatic protected default project), cycle-safe hierarchical folder trees, and Asset-only two-stage soft-delete trash/restore lifecycle (`assets.deleted_at`).
- **Directory Structure & Internal Services:**
  - `public/api.js`: Sealed gateway exporting ONLY the 3 mounted routers: `projectsRouter` (`/v1/projects`), `foldersRouter` (`/v1/folders`), and `trashRouter` (`/v1/trash`).
  - `public/tools.js`: Sealed surface exposing `ProjectService`, `FolderService`, `TrashService`, `ProjectRepository`, `FolderRepository`, `configureWorkspace`, `ensureDefaultProject`, `resolveProjectId`, `assertProjectAccess`, `moveItemToTrash`, `FolderError`, and canonical `Workspace*Error` classes (`WorkspaceError`, `WorkspaceValidationError`, `WorkspaceNotFoundError`, `WorkspaceConflictError`, `WorkspaceUnauthorizedError`).
  - `internal/controllers/`: `projectsController.js`, `foldersController.js`, `trashController.js`.
  - `internal/services/`: `ProjectService.js`, `FolderService.js`, `folderTree.js`, `TrashService.js`, `serviceAccessor.js`.
  - `internal/db/`: `workspaceClient.js`, `ProjectRepository.js`, `FolderRepository.js`.
  - `internal/errors.js`: `WorkspaceError`, `WorkspaceValidationError`, `WorkspaceNotFoundError`, `WorkspaceConflictError`, `WorkspaceUnauthorizedError`, `FolderError`.
- **Owned Database Tables:** `project`, `folders` (Asset soft-delete state lives directly on `public.assets.deleted_at`).

---

### System 7: Workflow Engine (`src/systems/workflow-engine/`)
- **Import Aliases:** `#workflow-engine/tools` *(no `public/api.js` — pure internal library system)*
- **Role:** Standalone, 100% queue-free, Redis-free, DB-free, single-execution DAG runner usable anywhere (inside a BullMQ worker, directly inside an HTTP service, or in a standalone script). Mechanically protected by `Rule R18`.
- **Directory Structure & Internal Modules:**
  - `public/tools.js`: Sealed **11-export** black-box surface: `verifyInput`, `calculateCost`, `createWorkflowEngine`, `runWorkflow`, `configureWorkflowAdapters`, and the 6 neutral `Workflow*Error` classes.
  - `internal/core/`: `NodeRegistry.js`, `GraphCompiler.js` (instance-scoped `WeakMap` plan cache), `JobExecutionContext.js`, `WorkflowExecutor.js` (reuses engine's `GraphCompiler`), `ExecutionEngine.js` (pure single-execution runner with pre-Wave-1 adapter validation and per-instance/per-run `onSuccess`/`onFailure` hooks).
  - `internal/adapters.js`: Canonical adapter seam (`getCharacterPromptContext`, `getElementPromptContext`, `getMediaById`, `getMediaUrls`, `getAssetPrimaryMedia`, `completeMedia`, `persistExternalMedia`, `assertOwns`, `assertOwnsAny`) wired once in `src/container.js` from `#media/tools` and `#identity/tools`, and locked in non-test environments.
  - `internal/nodes/`: `index.js` + 7 pure Base Nodes (`resolveRefsNode.js`, `llmNode.js`, `extractNode.js`, `textTemplateNode.js`, `imageGenerateNode.js`, `videoGenerateNode.js`, `saveMediaNode.js`, `mediaNodeHelpers.js`).
  - `internal/skills/`: `index.js` + 7 active `SKILL.md` skills.
  - `internal/workflows/`: `index.js` + 7 declarative V3 workflow blueprints (`imageGenerationV3.js`, `videoGenerationV3.js`, `characterSheetV3.js`, `imageEditV3.js`, `imageRelightV3.js`, `imageAnglesV3.js`, `imageRemoveBackgroundV3.js`).
  - `internal/errors.js`: `WorkflowEngineError`, `WorkflowValidationError`, `WorkflowCompilationError`, `WorkflowUpstreamError`, `WorkflowNotFoundError`, `WorkflowSafetyError`.
- **Owned Database Tables:** None (100% stateless and DB-free).
