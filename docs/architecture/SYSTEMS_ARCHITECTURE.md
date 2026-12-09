# apiOpenArt — Business Systems & Internal Services Reference (`SYSTEMS_ARCHITECTURE.md`)

> **Canonical Location:** `docs/architecture/SYSTEMS_ARCHITECTURE.md`  
> **Architecture:** 7 Self-Contained Business Systems + 1 Segmented Shared Technical Kernel (`#shared` & `#shared/redis`) + 1 Main API Router (`src/api/`).

---

## 1. How a Business System Is Structured

Every Business System inside `src/systems/<system>/` is a strict black box. It owns its HTTP controllers (if HTTP-facing), domain services, database repositories (if DB-backed), and errors inside one folder.

### Standard Internal Layers Inside Every System
1. **`public/api.js` (Web Gateway — HTTP-facing systems only):**
   - Exports the Express `Router` mounted by `src/api/routes.js`.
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

### System 1: Generation & Workflows (`src/systems/generation/`)
- **Import Aliases:** `#generation/api`, `#generation/tools`
- **Role:** Generation API, 1x fail-fast domain intake guards, BullMQ queue dispatching (`workflow-jobs`), and background worker execution delegating DAG runs to System 7 (`#workflow-engine/tools`) as a pure black box. Asset CRUD, repositories, and storage live in System 4 (`#media/api`, `#media/tools`).
- **Directory Structure & Internal Services:**
  - `public/api.js`: Sealed gateway exporting ONLY the 4 mounted routers: `imagesRouter` (`/api/images/*`), `videoRouter` (`/api/video/*`), `workflowsRouter` (`/api/workflows/{library,library/:workflow_id,assets/:project_id,project-data/:project_id,items/:id,items/:id/like}`), and `v2WorkflowsRouter` (`/api/v2/workflows/*`).
  - `public/tools.js`: Sealed 5-export surface exposing `configureGeneration`, `startGenerationWorker`, `WorkflowDispatchService`, `GenerationService`, and `GenerationRequestService`.
  - `internal/controllers/`: `imageController.js`, `videoController.js`, `generationControllerHelpers.js`, `generationsQueryController.js`, `generationsMutationController.js`, `projectController.js`.
  - `internal/services/`:
    - `GenerationService.js` & `GenerationRequestService.js`: 1x fail-fast intake gate, ownership checks, edit locks, placeholder persistence via `#media/tools`, and dispatch compensation.
    - `imageEditContract.js`: In-place image edit validation, raw-URL ban, inline entity extraction, and single-source relight/angles prompt templates.
    - `WorkflowDispatchService.js`: Consolidated BullMQ queue producer (`workflow-jobs`) with upfront `#workflow-engine/tools` `verifyInput()` validation and 3-attempt enqueue backoff.
    - `serviceAccessor.js`: DI wiring configured by `src/container.js`.
  - `internal/workers/`: `useCaseWorker.js` (BullMQ consumer spawning one fresh `createWorkflowEngine({ adapters, onFailure })` per job + `createGenerationFailureHandler`) and `worker.js` (starts `useCaseWorker` + 5m Reservation Reaper).
  - `internal/db/`: `generationClient.js`.
- **Owned Database Tables:** None directly (persists placeholders and assets exclusively via System 4 `#media/tools`).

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

### System 3: Billing & Wallet (`src/systems/billing/`)
- **Import Aliases:** `#billing/api`, `#billing/tools`
- **Role:** Financial ledger managing user credit balances, credit packages, two-phase credit holds (`reserve`, `capture`, `release`), stale hold expiration reaper, and failed operations retry.
- **Directory Structure & Internal Services:**
  - `public/api.js`: Mounts `/api/wallet/*` (`walletRouter`) and `/api/payments/*` (`paymentsRouter`).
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
- **Role:** Exclusive owner of raw media files, cloud storage, ingestion/quota policies, and the three isolated media-bearing domain entity modules (`assets`, `characters`, `elements`), consolidated under `docs/adr/0012-consolidate-media-bearing-entities-into-media-system.md` with domain-true junction models and black-box DTO/resolution helpers documented in `docs/adr/0013-domain-true-media-relations-and-black-box-delegation.md`.
- **Sibling Module Isolation (`Rule R10`):** Feature modules (`internal/assets/`, `internal/characters/`, `internal/elements/`) may import `src/systems/media/internal/core/**` and `src/systems/media/internal/errors.js`, but are mechanically forbidden from cross-importing each other.
- **Directory Structure & Internal Modules:**
  - `public/api.js`: Sealed gateway exporting `mediaIngestRouter` (`/api/media/*`), `assetsRouter` (`/api/assets/*`), `workflowsRouter` (`/api/workflows/*` Assets CRUD), `charactersRouter` (`/api/characters/*`), `elementRoutes` (`/api/v2/elements/*`, including canonical `PATCH /api/v2/elements/:id/cover`), and `createUploadMiddleware`.
  - `public/tools.js`: Unified public surface exposing DTO media tools (`createPendingMedia`, `persistExternalMedia`, `completeMedia`, `markMediaFailed`, `linkMediaToEntity`, `getMediaUrls`, `getMediaById`, `getWorkflowVisualMedia`, `getWorkflowPrimaryMedia`, `getAssetPrimaryMedia`, `deleteMedia`), Assets CRUD & composition exports (`WorkflowService`, `WorkflowMediaService`, `WorkflowAuthorizationService`, `WorkflowRepository`, `WorkflowMediaRepository`, `AssetUploadService`, `toAssetDto`, `assertMediaUsable`, `configureAssets`), Characters exports (`CharacterService`, `CharacterMediaService`, `CharacterRepository`, `CharacterMediaRepository`, `configureCharacters`, `getCharacterPromptContext`, `validateCharacterExists`, `formatCharacterMediaItem`, `resolveCharacterSheetMedia`, `Characters*Error`), Elements exports (`ElementService`, `ElementMediaService`, `ElementAnalysisService`, `ElementRepository`, `ElementMediaRepository`, `configureElements`, `getElementPromptContext`, `validateElementsExist`, `formatElementMediaItem`, `resolveElementCoverMedia`, `Elements*Error`), upload policies, and typed `Media*Error` classes.
  - `internal/core/`: Shared media platform kernel (may be imported by sibling modules):
    - `controllers/`: `mediaController.js`.
    - `services/`: `MediaService.js`, `MediaLifecycleService.js`, `MediaUploadService.js`, `mediaMetadataResolver.js`, `mediaStatus.js`, `saveTypes.js`, `serviceAccessor.js`.
    - `ingestion/`: `MediaInspector.js` (`sharp`), `MediaMetadataExtractor.js`, `SourcePolicy.js` (SSRF protection), `SourceReader.js`, `SourceResolver.js`, `UploadPolicy.js`, `sizeLimitedStorage.js`.
    - `storage/`: `StorageService.js`, `StoragePathResolver.js`, `storageFactory.js`, `IStorageProvider.js`, `streamUtils.js`, `providers/SupabaseStorageProvider.js`, `providers/InMemoryStorageProvider.js`.
    - `db/`: `mediaClient.js`, `MediaRepository.js`.
  - `internal/assets/`: Versioned asset containers & workflow-media CRUD (`asset_media` preserves `version_number`, `parent_media_id`, `role`, and `is_primary` for version pinning):
    - `controllers/`: `workflowsController.js`.
    - `services/`: `WorkflowService.js`, `WorkflowMediaService.js`, `WorkflowAuthorizationService.js`, `AssetUploadService.js`, `assetDto.js`, `mediaGuards.js`, `serviceAccessor.js`.
    - `db/`: `BaseRepository.js`, `WorkflowRepository.js`, `WorkflowMediaRepository.js`, `workflowMediaLinker.js`, `workflowMediaOps.js`, `workflowMediaRole.js`.
  - `internal/characters/`: Persistent AI character personas, traits, and pure typed-relation media (`character_media.role IN ('sheet', 'detail')` ONLY, zero `is_primary`; dispatches character sheet generation via `WorkflowDispatchService` from `#generation/tools`):
    - `controllers/`: `characterController.js`.
    - `services/`: `CharacterService.js`, `CharacterMediaService.js`, `CharacterGenerationService.js`, `characterMediaDto.js`, `serviceAccessor.js`.
    - `db/`: `characterClient.js`, `CharacterRepository.js`, `CharacterMediaRepository.js`.
    - `errors.js`: `CharactersError`, `CharactersValidationError`, `CharactersNotFoundError`, `CharactersConflictError`, `CharactersUnauthorizedError`.
  - `internal/elements/`: Reusable visual reference elements (outfits, props, styles, backgrounds), flat max-6 `is_cover`-only media (`element_media.is_cover` ONLY, zero `role`, zero `is_primary`, canonical `PATCH /api/v2/elements/:id/cover`, no auto-promotion on cover delete), consistency guidelines, and `@Element` prompt token resolution:
    - `controllers/`: `elementController.js`.
    - `middleware/`: `elementUploadGuard.js`.
    - `services/`: `ElementService.js`, `ElementMediaService.js`, `ElementAnalysisService.js`, `elementMediaDto.js`, `promptBuilderProService.js`, `serviceAccessor.js`.
    - `db/`: `elementClient.js`, `ElementRepository.js`, `ElementMediaRepository.js`.
    - `errors.js`: `ElementsError`, `ElementsValidationError`, `ElementsNotFoundError`, `ElementsConflictError`, `ElementsUnauthorizedError`.
  - `internal/errors.js`: Unified `MediaError`, `MediaValidationError`, `MediaNotFoundError`, `MediaConflictError`, `MediaStorageError`, `MediaUploadError`, `MediaQuotaError`, `UploadError`, `QuotaError`, `StorageError`, `StorageValidationError`.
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
- **Role:** Organizes user projects, cycle-safe hierarchical folder trees, and two-stage soft-delete trash/restore lifecycle. `ProjectReadService.js` delegates Character and Element media formatting and sheet/cover resolution exclusively to `#media/tools` (`formatCharacterMediaItem`, `resolveCharacterSheetMedia`, `formatElementMediaItem`, `resolveElementCoverMedia`) as black boxes.
- **Directory Structure & Internal Services:**
  - `public/api.js`: Sealed gateway exporting ONLY the 4 mounted routers: `projectsRouter` (`/api/projects/*`), `foldersRouter` (`/api/folders/*`), `trashRouter` (`/api/trash/*`), and `workspaceBulkRouter` (`/api/workspace/*`).
  - `public/tools.js`: Sealed surface exposing `ProjectService`, `ProjectReadService`, `FolderService`, `TrashService`, `ProjectRepository`, `FolderRepository`, `configureWorkspace`, `assertProjectAccess`, `moveItemToTrash`, `FolderError`, and canonical `Workspace*Error` classes (`WorkspaceError`, `WorkspaceValidationError`, `WorkspaceNotFoundError`, `WorkspaceConflictError`, `WorkspaceUnauthorizedError`).
  - `internal/controllers/`: `projectsController.js`, `foldersController.js`, `trashController.js`.
  - `internal/services/`: `ProjectService.js`, `ProjectReadService.js`, `FolderService.js`, `folderTree.js`, `TrashService.js`, `serviceAccessor.js`.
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
  - `internal/adapters.js`: 9-key adapter seam (`getCharacterPromptContext`, `getElementPromptContext`, `getMediaById`, `getMediaUrls`, `getWorkflowPrimaryMedia`, `completeMedia`, `persistExternalMedia`, `assertOwns`, `assertOwnsAny`) wired once in `src/container.js` from `#media/tools` and `#identity/tools`, and locked in non-test environments.
  - `internal/nodes/`: `index.js` + 7 pure Base Nodes (`resolveRefsNode.js`, `llmNode.js`, `extractNode.js`, `textTemplateNode.js`, `imageGenerateNode.js`, `videoGenerateNode.js`, `saveMediaNode.js`, `mediaNodeHelpers.js`).
  - `internal/skills/`: `index.js` + 7 active `SKILL.md` skills.
  - `internal/workflows/`: `index.js` + 7 declarative V3 workflow blueprints (`imageGenerationV3.js`, `videoGenerationV3.js`, `characterSheetV3.js`, `imageEditV3.js`, `imageRelightV3.js`, `imageAnglesV3.js`, `imageRemoveBackgroundV3.js`).
  - `internal/errors.js`: `WorkflowEngineError`, `WorkflowValidationError`, `WorkflowCompilationError`, `WorkflowUpstreamError`, `WorkflowNotFoundError`, `WorkflowSafetyError`.
- **Owned Database Tables:** None (100% stateless and DB-free).
