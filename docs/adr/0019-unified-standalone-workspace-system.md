# ADR-0019: Unified Standalone-Portable Workspace System (`src/systems/workspace/`) & Rule R19

- **Status:** Accepted
- **Date:** 2026-12-19
- **Supersedes / Updates:** Supersedes `docs/adr/0012-consolidate-media-bearing-entities-into-media-system.md` & `docs/adr/0014-media-peer-modules-and-media-tools-boundary.md` system-level split; updates `AGENTS.md`, `CLAUDE.md`, `docs/architecture/ARCHITECTURE_RULES.md`, `docs/architecture/SYSTEMS_ARCHITECTURE.md`, and `docs/agents/GLOSSARY.md`.

## Context

Prior to this ADR, data entities (`media`, `assets`, `characters`, `elements` in `src/systems/media/`) and workspace organization (`projects`, `folders`, `trash` in `src/systems/workspace/`) lived in two separate Business Systems. Codebase inspection revealed that the 2-system split was artificial and actively degraded modularity and portability:

1. **Broken One-Way & Cross-Table Boundaries:** Zero production systems outside `src/container.js` imported `#workspace/tools`, while every service in `workspace` (`ProjectService`, `FolderService`, `TrashService`) imported `#media/tools`. `FolderRepository` queried `public.assets` directly, `ProjectRepository` embedded `media`, `TrashService` owned zero tables and mutated `assets.deleted_at`, and `public.media` rows carried `project_id` and `reap_media_if_orphan` across all entity junction tables.
2. **Rule R14 Composition-Root Contortions:** Because `workspace -> #media/tools`, `media` could not import `#workspace/tools`, forcing `src/container.js` to manually thread `resolveProjectIdHook` 7 times and bind `FolderService <-> AssetService` circularly via late-binding setters (`setAssetService`, `setPermanentDeleteWorkflow`) while duplicating `collectFolderSubtreeIds`.
3. **Portability Blockers:** `ElementAnalysisService` statically imported `executeLLM` from `#models/tools`, and 12 files across `media` + `workspace` statically imported `#identity/tools` (`requireAuth`, `rateLimit`, `assertOwns`, `toMediaIdList`), making it impossible to lift the data & organization subsystem into another application standalone without crashing Node ESM (`ERR_PACKAGE_IMPORT_NOT_DEFINED`).

## Decision

We merged `src/systems/media/` and `src/systems/workspace/` into **one standalone-portable black-box Business System: `src/systems/workspace/`** (`#workspace/api` + `#workspace/tools`), reducing `apiOpenArt` from **7 → 6 Business Systems** with **zero HTTP/URL changes across all 58 `/v1/*` routes**, **zero database schema migrations**, and **zero OpenAPI/Postman drift**:

1. **7 Stratified Peer Modules Inside `src/systems/workspace/internal/` (5-Layer Internal DAG — `Rule R10`):**
   - **Layer 0 (Leaf):** `internal/media/` — pure `public.media`, cloud storage, ingestion, upload middleware, and media lifecycle (imports 0 sibling modules).
   - **Layer 1:** `internal/projects/` — `public.project` lifecycle and default project resolution (imports `internal/media/tools.js` only).
   - **Layer 2:** `internal/folders/`, `internal/characters/`, `internal/elements/` — strictly isolated from each other; may import only `internal/media/tools.js` and `internal/projects/tools.js`.
   - **Layer 3:** `internal/assets/` — versioned `public.assets` + `asset_media` (imports `media`, `projects`, `folders` via `tools.js` only).
   - **Layer 4:** `internal/trash/` — asset-only soft-delete lifecycle with zero owned DB tables (imports `media`, `projects`, `assets` via `tools.js` only).
   - **Root-Aggregator Seal (`Rule R10`):** Peer modules may import only leaf root files (`internal/errors.js`, `internal/ownership.js`) and lower-layer `internal/<allowed>/tools.js`—never root aggregators (`internal/bootstrap.js`, `internal/ownershipResolvers.js`, `internal/httpAuth.js`) or deep sibling subpaths. Root aggregators and `public/tools.js` may only import root files and `internal/<mod>/tools.js`.
2. **True Standalone ESM Portability (`Rule R19` Closed Positive Allowlist):**
   - Inverted `ElementAnalysisService` (`#models/tools` → injected `executeVisionLLM` port; fails closed `501 VISION_ANALYSIS_UNAVAILABLE` when omitted).
   - Moved pure `toMediaIdList` to `src/shared/utils/mediaReferenceUtils.js` (`#shared`, re-exported from `#identity/tools`).
   - Removed **all** `#identity/tools` imports from `src/systems/workspace/**`:
     - Split ownership into leaf `src/systems/workspace/internal/ownership.js` (`assertWorkspaceOwns`) and aggregator `src/systems/workspace/internal/ownershipResolvers.js` (`createWorkspaceOwnershipResolvers`), preventing both `Rule R14` cycles and dual-registry split-brain (`apiOpenArt` delegates to `#identity/tools`'s single registry via `auth.assertOwns`; standalone hosts auto-fall back to the built-in resolver map).
     - Isolated Express auth/rate-limiting in `src/systems/workspace/internal/httpAuth.js` using named lazy wrappers (`requireAuth`, cached `rateLimit(policy)`) preserving static router exports in `src/systems/workspace/public/api.js` and route inspection in `scripts/dump-routes.js`, failing closed `500 WORKSPACE_AUTH_NOT_CONFIGURED` if unwired.
   - Added **Rule R19** in `scripts/arch-check.cjs`: closed positive allowlist for `src/systems/workspace/**` permitting ONLY `node:*`, intra-system relative paths, `#shared`, `#shared/db/supabase.js` (inside `internal/<mod>/db/**` only), `express` (`public/api.js`), `multer` (`internal/media/middleware/**`), and `sharp` (`internal/media/{ingestion,services}/**`). Zero peer systems, zero `#shared/redis`, zero AI/queue SDKs.
3. **Encapsulated Bootstrap Factory (`createWorkspaceSystem`) & Acyclic Folder/Asset Wiring:**
   - Created `src/systems/workspace/internal/bootstrap.js` (`createWorkspaceSystem({ auth, executeVisionLLM, storageService, db })`) so `src/container.js` wires the entire 7-module subsystem in one call.
   - Separated read-only folder queries (`createFolderQueryPort` in `src/systems/workspace/internal/folders/services/folderQuery.js`) from cascade folder deletion (`FolderService.deleteFolder`), eliminating `.setAssetService()`, `.setPermanentDeleteWorkflow()`, and duplicate `collectFolderSubtreeIds`.
   - Moved `countAssetsByFolder`, `countAssetsByFolderIds`, and `countAssetsIn` out of `FolderRepository` onto `AssetRepository` (`public.assets` exclusive owner).
   - Added `createCharacterSheetPlaceholderAtomic` in `src/systems/workspace/internal/characters/tools.js` so `GenerationV1Service` never mutates `db.media` + `db.characterMedia` directly.

## Alternatives Considered

1. **Keep 2 Systems (`media` + `workspace`) and Patch Coupling:** Rejected. Preserves artificial boundary friction across every single table (`public.media.project_id`, `public.assets.deleted_at`, `FolderRepository -> assets`, `ProjectRepository -> media`) and prevents lifting data+organization as one portable unit.
2. **Split Pure Binary `media` Storage Kernel vs Domain `workspace`:** Rejected. `public.media` already carries `project_id`, joins `project(user_id)`, and executes `reap_media_if_orphan` across `asset_media`, `character_media`, and `element_media`; splitting them still forces bidirectional cross-system coupling.
3. **Transitional `#media/*` Re-Export Shim:** Rejected. Only 5 `src/` files outside `media` + `workspace` imported `#media/*`; an atomic cutover avoids phantom-system pollution in `docs/agents/service-catalog.md`.

## Consequences

- `apiOpenArt` has **6 clean Business Systems**: `generation`, `models`, dormant `billing` (ADR-0018), `workspace`, `identity`, and `workflow-engine`.
- `src/systems/workspace/` can be extracted into any other Node ESM service with zero `#identity/tools`, `#models/tools`, or Redis dependencies, mechanically guaranteed by **Rule R19** (`arch-baseline.json` = `{}`).
- All 7 internal modules remain strict black boxes enforced by **Rule R10** and **Rule R14**.
- All **58 `/v1/*` endpoints**, OpenAPI 3.1 spec (`docs/api/openapi.json`), and Postman collection (`postman/apiOpenArt-v1.postman_collection.json`) remain 100% backward-compatible with zero HTTP drift.
