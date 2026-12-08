# GLOSSARY.md — Canonical Domain & Architectural Vocabulary (`apiOpenArt`)

> **Canonical Location:** `docs/agents/GLOSSARY.md`  
> This glossary defines the authoritative domain and architectural terminology across all 7 Business Systems in `apiOpenArt`.

---

## 1. Architectural Concepts

### Business System
A self-contained black-box module located in `src/systems/<system>/` (`generation`, `models`, `billing`, `media`, `identity`, `workspace`, `workflow-engine`). Exposes functionality exclusively via `public/api.js` (HTTP Web Gateway, for systems with HTTP routes) and `public/tools.js` (System Tools Interface). All implementation details live strictly inside `internal/`.

### Web Gateway (`public/api.js`)
An Express router exposing HTTP endpoints (`req, res`) mounted by the Main Router (`src/api/routes.js`). Responsible for route definitions, attaching auth/rate-limit/upload middlewares, and delegating to `internal/controllers/`.

### Tools Interface (`public/tools.js`)
The contract of async functions and DTO factories exposed to other Business Systems, background workers, and `src/container.js` via `#<system>/tools`.

### Internal Boundary (`internal/`)
Strictly private controllers (`internal/controllers/`), services (`internal/services/`), database repositories (`internal/db/`), and domain errors (`internal/errors.js`) of a Business System. External files are forbidden from importing anything inside `internal/` (`Rule R10`).

### Shared Technical Kernel (`src/shared/` / `#shared` & `#shared/redis`)
Pure technical utilities with zero domain business logic: validated environment config (`src/shared/config/env.js`), raw Supabase factory (`src/shared/db/supabase.js`), base error classes and neutral public sanitization (`src/shared/errors/AppError.js`, `src/shared/errors/sanitizeError.js`), structured Pino logging (`src/shared/logger/index.js`), pure helpers (`pathUtils.js`, `templateUtils.js`, `mediaTypeUtils.js`, `ratioUtils.js`, `assetDto.js`), and lazy-connected Redis singletons segmented behind `#shared/redis` (`src/shared/redis/index.js`, `lazyConnect: true`) so pure systems like `workflow-engine` and `models` never load `ioredis`.

### Main API Router (`src/api/routes.js`)
The single HTTP entry point mounting all 6 `#<system>/api` routers (`generation`, `models`, `billing`, `media`, `identity`, `workspace`) plus health/readiness probes (`src/api/probes/health.js`, `src/api/probes/ready.js`).

---

## 2. Domain & Operational Concepts

### Two-Phase Credit Hold
The mandatory financial safety protocol for billable AI operations enforced at the domain/billing boundary via `#billing/tools` — never coupled inside `ExecutionEngine.js` core:
1. **Reserve**: Upfront credit hold (`reserveCredits`) placed before dispatching the BullMQ job.
2. **Protected Dispatch**: Enqueue the job via `WorkflowDispatchService.js`; if enqueueing throws `GenerationQueueDispatchError` (503), the calling intake service immediately releases the hold (`rollbackCredits`) and marks placeholder media as `failed`.
3. **Settle / Rollback**: Settle the hold (`settleCredits`) on completion or refund (`rollbackCredits`) on failure/crash, backed by `ReservationReaperService.js` for stale holds.

### Asset, Asset Media Versioning & Workflow Run
- **Asset (`public.assets` table, formerly `public.workflow`; documented in `docs/adr/0010-decoupled-entities-and-versioned-asset-containers.md`)**: A persistent creative container in a project (`source_type`: `'upload' | 'generation'`, optional `source_asset_id` lineage, `metadata jsonb`, `folder_id`, `favorited`) owning versioned media items via `public.asset_media` (`version_number`, `parent_media_id`, `role`: `'original' | 'output' | 'edit'`, single `is_primary = true`).
- **Workflow & Workflow Run**: A compiled V3 DAG blueprint in `workflow-engine` (e.g., `image-generation-v3`, `video-generation-v3`) and its ephemeral in-memory/queued execution instance identified by `runId` / `executionId` inside an isolated `JobExecutionContext` (`JobExecutionContext.js`, separating `identity.blueprintId` from target `identity.assetId`) and orchestrated by `WorkflowExecutor.js`.

### Standalone Workflow Engine (`workflow-engine`)
System 7 (`src/systems/workflow-engine/`): a standalone, 100% queue-free, DB-free, and domain-agnostic DAG execution system exposing a sealed 11-export Tools Interface (`#workflow-engine/tools`: `verifyInput`, `calculateCost`, `createWorkflowEngine`, `runWorkflow`, `configureWorkflowAdapters`, and the 6 neutral `Workflow*Error` classes). Enforced by `Rule R18`, it knows nothing about Redis, BullMQ, workers, multi-job concurrency, Supabase, or HTTP controllers; peer domain capabilities (`media` — covering core media, assets, characters, and elements — plus `identity`) are injected via a 9-key adapter seam wired in `src/container.js`. Lifecycle hooks (`onSuccess`, `onFailure`) are strictly instance-scoped or per-run.

### Declarative Workflow Rules
The workflow-level governance contract declared as an immutable `rules` object on every V3 workflow blueprint in `src/systems/workflow-engine/internal/workflows/` (`imageGenerationV3.js`, `videoGenerationV3.js`, `characterSheetV3.js`, `imageRelightV3.js`, `imageAnglesV3.js`, `imageEditV3.js`, `imageRemoveBackgroundV3.js`; documented in `docs/adr/0008-declarative-workflow-rules-and-media-resolution.md`):
- **Rule Fields**: Governs `allowedTasks`, `allowClientModelSelection` / `lockedModel`, `allowSystemOnlyModels`, `promptPolicy`, `mediaParameters` (declared workflow/media ID keys resolved generically into verified URLs by `src/systems/workflow-engine/internal/nodes/base/resolveRefsNode.js`), and `maxOutputs`.
- **Pure Central Enforcement**: Validated fail-fast by `ExecutionEngine.verifyInput()` (`src/systems/workflow-engine/internal/core/ExecutionEngine.js`) via `#models/tools` (`src/systems/models/public/tools.js`) under `Rule R18`, and mirrored at HTTP intake in `src/systems/generation/internal/services/GenerationRequestService.js` (task/visibility validation, audio/video reference ownership checks, and `batch_size` stripping) before `WorkflowDispatchService.js` enqueues any job.

### Workflow Dispatch Service (`WorkflowDispatchService.js`)
The consolidated queue-publishing service inside `src/systems/generation/internal/services/WorkflowDispatchService.js` (exported on `#generation/tools`). Validates inputs fail-fast via `#workflow-engine/tools` `verifyInput()`, owns the BullMQ `workflow-jobs` producer queue with bounded 3-attempt enqueue backoff, returns `{ status: "queued", workflowId, executionId, runId, workflowRunId, jobId }`, and throws `GenerationQueueDispatchError` (503) on failure so intake services retain single ownership of synchronous placeholder compensation.

### 4-Layer Composable V3 Architecture
The locked separation of responsibilities across the V3 Generation & Edit pipeline so Base Nodes remain composable into future Composite Nodes and User Workflows:
- **Layer 1 — API, Intake Guards & Queue Dispatch (`generation`)**: Thin HTTP adapters delegating to domain intake services (`GenerationRequestService.js`, `CharacterGenerationService.js`) for auth, ownership (1x fail-fast gate), rate limits, domain validation, concurrency guards, placeholder creation, and asynchronous Redis enqueueing via `WorkflowDispatchService.js`.
- **Layer 2 — Standalone Pure Workflow Engine (`workflow-engine`)**: Queue-free, single-execution DAG compiler and parallel wave executor exposing `verifyInput`, `calculateCost`, `createWorkflowEngine`, `runWorkflow`, and per-instance/per-run lifecycle hooks (`onSuccess` / `onFailure`), with zero Redis, BullMQ, billing, DB, or domain coupling.
- **Layer 3 — Pure Base Nodes**: Stateless, single-responsibility DAG units (`internal/nodes/base/*`) with a strict `inputs -> execute() -> outputs` contract, adapter injection for peer domain lookups/persistence, zero billing/queue/retry awareness, and report-don't-decide typed error handling.
- **Layer 4 — Storage & DB Tools (`media` & `billing`)**: Idempotent permanent object-storage persistence, real media dimension extraction, atomic DB completion guards, compensating storage discard on commit failure, and Two-Phase Credit Holds.

### Fail-Fast Generation Policy & Worker Lock Safety
AI generation executions run single-attempt fail-fast (`maxAttempts: 1` on `ImageGenerateNode`, `VideoGenerateNode`, and `LlmNode`; `maxRetries: 0` default in `RuntimeExecutor`) while keeping status polling alive for already-submitted async provider jobs (capped at `180s` for WaveSpeed image/edit/upscale/remove-background and `600s` for video). On any failure or stall, `useCaseWorker.js` (`concurrency: envConfig.useCaseWorkerConcurrency` [default `6`, clamped `1..20`], `lockDuration: 300_000`, `lockRenewTime: 60_000`, `stalledInterval: 60_000`, `maxStalledCount: 0`) spawns one fresh isolated `createWorkflowEngine({ adapters, onFailure })` per job, fails closed without re-executing the provider call, and invokes `createGenerationFailureHandler({ markMediaFailed })` strictly on explicit `serverContext.mediaIds`.

### Service-Role Repository Access
All server-side database repositories across the DB-backed Business Systems default to `supabaseAdmin || supabase` so background workers (`useCaseWorker`, `walletWorker`, reapers) and HTTP services never fail under RLS in production while ownership checks are enforced explicitly at the service/controller boundary. (`models` and `workflow-engine` are stateless and DB-free.)

### Model Catalog Taxonomy (3-Axis)
The 100% frontend-agnostic classification model inside System 2 (`src/systems/models/`, documented in `docs/adr/0007-backend-first-model-catalog-taxonomy.md`) served through a single cached catalog projection (`src/systems/models/internal/services/catalogQueries.js`, delegated by `src/systems/models/internal/services/catalogPresentation.js` and `src/systems/models/internal/controllers/modelsController.js`) over the sealed 13-export `#models/tools` interface (`src/systems/models/public/tools.js`):
- **Axis 1 — `domain`**: Output media type (`image`, `video`, `upscale`, `remove_background`, `llm`) preserved for runtime output validation (`src/systems/models/internal/mapping/outputValidator.js`).
- **Axis 2 — `tasks`**: Closed 11-task backend domain vocabulary validated fail-fast in `src/systems/models/internal/registry/modelRegistry.js` (`image_generation`, `image_upscale`, `remove_background`, `image_layers`, `ads_studio`, `video_generation`, `video_upscale`, `video_edit`, `motion_control`, `cinema_studio`, `llm`). Direct server-bound workflows (`characters`, `elements`, `relight`, `angles`, `image-edit`) live in `workflow-engine` outside this taxonomy.
- **Axis 3 — Auto-Derived `modalities` & `requiredInputs`**: Input/output modalities (`text`, `image`, `video`, `audio`) and required parameter keys derived automatically from `domain` and canonical `parameters`, paired with uppercase-normalized `badge` (`PRO`, `FAST`, `ULTRA`, `RECOMMENDED`), `status`, and cached `defaultCost`.

### Media & Save Types
Multimodal (`image`, `video`, `audio`) raw files and media-bearing entity modules (`internal/core/`, `internal/assets/`, `internal/characters/`, `internal/elements/`, with sibling module isolation enforced by `Rule R10`; documented in `docs/adr/0009-multimodal-media-audio-and-metadata.md`, `docs/adr/0010-decoupled-entities-and-versioned-asset-containers.md`, and `docs/adr/0012-consolidate-media-bearing-entities-into-media-system.md`) stored and tracked by `src/systems/media/` (`public.media` plus `public.assets`, `public.asset_media`, `public.characters`, `public.character_media`, `public.elements`, `public.element_media`) with declarative retention, quota, and storage bucket policies defined in `src/systems/media/internal/core/services/saveTypes.js`, folder allowlists in `src/systems/media/internal/core/storage/StoragePathResolver.js`, and 3-table cross-junction orphan reaping (`unlink_asset_media_and_reap_orphan`, `unlink_character_media_and_reap_orphan`, `unlink_element_media_and_reap_orphan`) so shared `public.media` rows are preserved until their final link across all three tables is removed.
- **Pure-JS Ingestion & Metadata Persistence**: `src/systems/media/internal/core/ingestion/MediaInspector.js` and `MediaMetadataExtractor.js` perform zero-binary magic-byte sniffing and container parsing across image, video, and audio formats, persisting universal columns (`media_type`, `mime_type`, `file_size`) and modality-specific technical attributes (`width`, `height`, `duration_ms`, `fps`, `has_audio`, `codec`, `sample_rate`, `channels`, `thumbnail_url`) inside `public.media.metadata` (`jsonb`, `supabase/migrations/20261205081500_baseline.sql`).
- **Modality-Aware Metadata & Terminal-Success Safety**: `MediaRepository.js` packs modality attributes into `metadata jsonb` on writes (without fabricating `width`/`height` for audio) and hydrates normalized DTO fields on reads; `markMediaFailed` refuses to overwrite terminal `status = 'success'` rows to protect multi-output and chained workflows.

### In-Place Image Edit (Relighting & Camera Angles)
A single-output image transformation (`Relighting` or `Camera Angles`) targeting an existing `Workflow` by `workflow_id`:
- **Server-Resolved Source Media**: The client sends only `workflow_id` (never `media_id`); the backend resolves the workflow's current primary `Media` (`is_primary = true`), validates ownership, completed status, and non-trashed workflow state, and records it as `source_media_id` in `generation_config`.
- **Parent Ownership**: Appends a new `Media` row to the same `Workflow` (never creating a duplicate workflow) while preserving all prior media rows intact.
- **Immediate Primary Selection**: The newly created edit placeholder immediately becomes the workflow's primary media (`is_primary = true`) upon creation, allowing successive edits on the same `workflow_id` to chain automatically.
- **Server-Locked Model**: The underlying image-editing model is fixed on the server per edit use case and cannot be chosen or overridden by the client.
- **Relighting**: Re-illuminates the workflow's primary image using explicit single-light controls (`light_type`, `brightness`, `color`, `size`, `rotation`, `tilt`, optional `distance`) while preserving subject identity and composition. Rendered once in `imageEditContract.js` and executed as a 3-node zero-LLM DAG (`resolve_refs -> generate_image -> save_media`).
- **Camera Angles**: Re-renders the workflow's primary image from a new virtual camera pose defined by `rotation`, `tilt`, and `zoom` while preserving subject, scene, and lighting continuity. Rendered once in `imageEditContract.js` and executed as a 3-node zero-LLM DAG (`resolve_refs -> generate_image -> save_media`).

### Character
A standalone persistent AI persona managed by `src/systems/media/internal/characters/` (exposed via `#media/api` and `#media/tools`; backed by `public.characters` with consolidated `profile jsonb` + `public.character_media` via `CharacterMediaRepository.js`) with turnaround sheets, detail references, and direct ownership (`user_id`, `project_id`), completely decoupled from `public.assets`.

### Element
A standalone reusable visual reference entity (outfit, prop, style, background) managed by `src/systems/media/internal/elements/` (exposed via `#media/api` and `#media/tools`; backed by `public.elements` with `user_id`, `project_id`, `is_favorited` + `public.element_media` via `ElementMediaRepository.js`) with consistency guidelines, native cover/favorite endpoints, and `@Element` prompt token resolution, completely decoupled from `public.assets`.

### Workspace (Projects, Folders, Trash)
Organizational hierarchy managed by `src/systems/workspace/`, providing project containers (`ProjectService.js`), cycle-safe nested folders (`FolderService.js`, `folderTree.js`), and a two-stage soft-delete trash lifecycle (`TrashService.js`) stored directly on `public.assets.deleted_at`:
- **Folder Deletion**: Permanently removes a folder and its nested subfolder subtree after idempotently soft-deleting all contained Assets (`assets.deleted_at`) and unlinking their `folder_id`. Folders themselves never enter Trash.
- **Trash (Two-Stage Asset Soft-Delete)**: Soft-delete lifecycle represented directly by `public.assets.deleted_at` (`NULL` = active, timestamp = trashed). Restoring a trashed Asset clears `deleted_at = NULL` and returns it unfiled to the project root if its original folder was deleted (`folder_id = NULL`), and deleting a folder containing already-trashed Assets preserves their original `deleted_at` rather than permanently deleting them.
- **Bulk Workspace Delete**: Unified, explicit Move-to-Trash bulk action (`POST /api/workspace/bulk-delete`) accepting typed ID arrays (`folder_ids`, `asset_ids` / legacy `workflow_ids`, `character_ids`, `element_ids`, max 100 total input IDs). Deduplicates overlapping folder subtrees and items, verifies ownership all-or-nothing upfront, idempotently moves all active Assets into Trash (preserving already-trashed items without permanently deleting them), unlinks Assets from deleted folders (`folder_id = null`), permanently deletes selected folder subtrees deepest-first, and directly deletes standalone Characters/Elements (with 3-table safe orphan reaping).
- **Trash Permanent Bulk Delete & Empty Trash**: Explicit permanent destruction action (`POST /api/trash/delete`) for Assets already in Trash — accepting either selected trashed `asset_ids` / `workflow_ids` (max 100, rejecting active non-trashed items) or `{ all: true, project_id? }` to empty Trash. Runs permanent cleanup (assets, 3-table orphan media reaping, storage object deletion) with configurable bounded concurrency (`BULK_DELETE_CONCURRENCY`).
