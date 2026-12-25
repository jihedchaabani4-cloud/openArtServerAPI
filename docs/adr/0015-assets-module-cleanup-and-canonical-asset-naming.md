# ADR-0015: Assets Module Cleanup, Decomposition & Canonical `Asset*` Naming

- **Status:** Accepted
- **Date:** 2026-12-09
- **Supersedes / Updates:** Updates `docs/adr/0009-multimodal-media-audio-and-metadata.md`, `docs/adr/0011-assets-deleted-at-soft-delete-and-elements-pluralization.md`, `docs/adr/0012-consolidate-media-bearing-entities-into-media-system.md`, `docs/adr/0014-media-peer-modules-and-media-tools-boundary.md`, `docs/architecture/SYSTEMS_ARCHITECTURE.md`, `docs/architecture/ARCHITECTURE_RULES.md`, `docs/architecture/GENERATION_SYSTEM_ARCHITECTURE.md`, and `docs/agents/GLOSSARY.md` <!-- no-check -->

## Context

Even after ADR-0010 migrated `public.workflow` to `public.assets` / `public.asset_media`, ADR-0012 consolidated `assets` into System 4 (`src/systems/media/`), and ADR-0014 established the 4 equal black-box peer modules (`media`, `assets`, `characters`, `elements`), `src/systems/media/internal/assets/` still carried four layers of legacy debt: <!-- no-check -->

1. **Legacy `Workflow*` Naming & Double-Aliases:** Files, classes, repository methods, container handles (`db.workflows`, `db.workflowMedia`), and `#media/tools` exports still mixed `Workflow*` and `Asset*` names, confusing persistent `public.assets` containers with ephemeral DAG runs in `src/systems/workflow-engine/`.
2. **Monolithic God-Files:** The media orchestration service (1,809 lines) and junction repository (1,696 lines) combined upload attachment/rollback, orphan reaping/deletion, row normalization, and in-memory test-store logic inside single oversized files alongside an obsolete BaseRepository wrapper.
3. **Accumulated Dead Code:** Unused handlers, methods, and alias exports remained across the module (`getWorkflowHealth`/`runWorkflowDisabled` controller handlers, unused `_verify*` service delegates, dead `createMediaInWorkflow`/`assignMediaToWorkflow` service wrappers, dead repository CRUD methods and `*ByWorkflow` double-aliases, dead `markMediaStatus`/`markMediaFailed` duplicates in ops, unused `linkWorkflowMediaForCreatedRow`, and legacy role helpers).
4. **Raw `.client().from(...)` Queries in Services:** Services inside `internal/assets/services/` contained raw Supabase query fallbacks (`repo.client().from(...)`) instead of delegating strictly to repository methods in `internal/assets/db/`.

## Decision

We executed a canonical `Asset*` cutover and structural decomposition of `src/systems/media/internal/assets/` with **zero SQL schema migrations** and **100% preserved HTTP endpoints**: <!-- no-check -->

1. **Canonical `Asset*` Naming with Zero `Workflow*` Double-Aliases Inside `assets/`:**
   - Renamed every `assets/` file, class, and exported helper to canonical `Asset*` naming:
     - `src/systems/media/internal/assets/controllers/`: `assetsController.js`, `assetMediaController.js`. <!-- no-check -->
     - `src/systems/media/internal/assets/services/`: `AssetService.js`, `AssetMediaService.js`, `AssetMediaAttachmentService.js`, `AssetMediaDeletionService.js`, `AssetAuthorizationService.js`, `AssetUploadService.js`, `assetDto.js`, `mediaGuards.js`, `serviceAccessor.js`. <!-- no-check -->
     - `src/systems/media/internal/assets/db/`: `assetClient.js`, `AssetRepository.js`, `AssetMediaRepository.js`, `assetMediaRowNormalizers.js`, `assetMediaMemoryStore.js`, `assetMediaLinker.js`, `assetMediaOps.js`, `assetMediaRole.js`. <!-- no-check -->
   - Contracted `src/systems/media/public/tools.js` (`#media/tools`) from 83 exports to **79 canonical exports** â€” replacing 7 legacy `Workflow*` names 1-for-1 (`WorkflowRepository`, `WorkflowService`, `WorkflowMediaService`, `WorkflowAuthorizationService`, `getWorkflowMediaRepository`, `getWorkflowVisualMedia`, `createMediaInWorkflow` -> `AssetRepository`, `AssetService`, `AssetMediaService`, `AssetAuthorizationService`, `getAssetMediaRepository`, `getAssetVisualMedia`, `createMediaInAsset`) and removing 4 duplicate double-aliases (`WorkflowMediaRepository`, `getWorkflowPrimaryMedia`, `createGenerationPlaceholderAtomic`, `appendMediaToWorkflow` -> canonical `AssetMediaRepository`, `getAssetPrimaryMedia`, `createAssetPlaceholderAtomic`, `appendMediaToAsset`), eliminating all 11 legacy `Workflow*` asset names. <!-- no-check -->
   - Removed the obsolete BaseRepository wrapper from `internal/assets/db/`.
2. **Decomposition into Focused Services & Repository Helpers:**
   - Split the 1,809-line media service into three focused services: `AssetMediaService.js` (facade & primary/detach coordination), `AssetMediaAttachmentService.js` (source resolution, attachment, rollback), and `AssetMediaDeletionService.js` (in-flight checks, media deletion, 3-table orphan reaping), keeping **every service file in `src/systems/media/internal/assets/services/` strictly under 500 lines**. <!-- no-check -->
   - Extracted pure row hydration helpers (`assetMediaRowNormalizers.js`) and the in-memory store (`assetMediaMemoryStore.js`) out of `AssetMediaRepository.js`.
   - Eliminated all raw `.client().from(` queries from `internal/assets/services/` and `internal/assets/controllers/`, routing every query through `AssetRepository.js` and `AssetMediaRepository.js`.
3. **Dead Code Removal & Canonical Container Wiring:**
   - Removed audited dead code across the `assets` module: `getWorkflowHealth`/`runWorkflowDisabled` in `assetsController.js`, `_verify*` delegates in `AssetService.js`, `createMediaInWorkflow`/`assignMediaToWorkflow` in `AssetMediaService.js`, 6 dead CRUD methods plus duplicate `*ByWorkflow` aliases in `AssetMediaRepository.js`, `getAsset` and the `workflowRepository` singleton in `AssetRepository.js`, dead `markMediaStatus`/`markMediaFailed` duplicates in `assetMediaOps.js`, `linkWorkflowMediaForCreatedRow` in `assetMediaLinker.js`, and `WORKFLOW_MEDIA_ROLES`/`inferWorkflowMediaRole`/`normalizeWorkflowMediaRole` in `assetMediaRole.js`.
   - Made `db.assets`, `db.assetMedia`, `assetService`, and `assetMediaService` canonical in `src/container.js` (removing `db.workflows` and `db.workflowMedia` aliases) and updated all production callers across `generation`, `workspace`, `identity`, `billing`, `workflow-engine`, and `tests/`.
4. **Intentionally Preserved Contracts & Out-of-Scope Identifiers:**
   - **HTTP URLs & `#media/api` Gateway Preserved:** All frontend-facing HTTP paths (`/api/workflows/*`, `/api/assets/*`, `/api/media/*`) and the sealed 6-export `#media/api` gateway (`assetsRouter`, `charactersRouter`, `createUploadMiddleware`, `elementRoutes`, `mediaIngestRouter`, `workflowsRouter`) remain 100% unchanged to avoid any breaking frontend contract changes.
   - **Generic `internal/media/` & Shared Error Identifiers Out of Scope:** Generic `public.media` lifecycle names (`MediaWorkflowLifecycleService`, `MEDIA_WORKFLOW_STATUS`, `areAllWorkflowMediaFailed` in `src/systems/media/internal/media/`) and shared error helper `isWorkflowReferenceQuotaError` (`src/systems/media/internal/errors.js`) were intentionally left out of scope for this `assets/` module cleanup. <!-- no-check -->

## Alternatives Considered

1. **Keep Permanent `Workflow*` Re-Export Aliases on `#media/tools` and `db.workflows`/`db.workflowMedia` on `src/container.js`:** Rejected. Dual naming causes perpetual drift between new and legacy code and confuses `public.assets` with System 7 (`workflow-engine`) DAG workflows.
2. **Rename HTTP Routes (`/api/workflows/*` -> `/api/assets/*`) Simultaneously:** Rejected. Frontend clients consume `/api/workflows/*` endpoints directly; changing HTTP paths requires coordinated frontend rollout and is orthogonal to internal backend cleanup.
3. **Expand Scope to Rename `internal/media/` Generic Lifecycle Symbols (`MEDIA_WORKFLOW_STATUS`, `MediaWorkflowLifecycleService`):** Rejected. Keeps the change tightly scoped to `internal/assets/` and its direct callers with clean reviewability and zero unrelated churn.

## Consequences

- `src/systems/media/internal/assets/` uses a single unambiguous `Asset*` domain vocabulary aligned with `public.assets` and `public.asset_media`. <!-- no-check -->
- Every service file under `src/systems/media/internal/assets/services/` is concise (<500 lines), focused on a single responsibility, and strictly isolated from raw Supabase `.client().from(...)` queries. <!-- no-check -->
- `#media/tools` is sealed at 79 canonical exports, `#media/api` remains sealed at 6 exports, and `src/container.js` exposes canonical `db.assets` / `db.assetMedia` / `assetService` / `assetMediaService`.
- Zero SQL schema changes (`supabase/` untouched) and zero breaking HTTP route changes.

## Verification

- Full quality gate (`npm run gate`) passes with zero exceptions:
  - `npm run arch`: `0` violations across `R1`â€“`R18` and Tarjan SCC cycle detection (`arch-baseline.json` = `{}`).
  - `npm run catalog`: `docs/agents/service-catalog.md` regenerated and synchronized.
  - `node scripts/check-doc-paths.cjs`: `0` missing file references across all markdown docs (`AGENTS.md`, `CLAUDE.md`, `docs/**`).
  - Secrets scan: PASS.
  - `npm test`: 100% PASS (`0` failed, `0` skipped).
- `AGENTS.md` and `CLAUDE.md` verified 100% byte-identical.
