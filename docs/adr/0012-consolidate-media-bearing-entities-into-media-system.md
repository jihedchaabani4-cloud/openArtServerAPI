# ADR-0012: Consolidate Media-Bearing Entities (`assets`, `characters`, `elements`) into the `media` System

- **Status:** Accepted
- **Date:** 2026-12-08
- **Supersedes / Updates:** Updates `docs/adr/0010-decoupled-entities-and-versioned-asset-containers.md` and `docs/architecture/SYSTEMS_ARCHITECTURE.md` (refined by `docs/adr/0014-media-peer-modules-and-media-tools-boundary.md` and `docs/adr/0015-assets-module-cleanup-and-canonical-asset-naming.md`)

## Context

After ADR-0010 decoupled `public.assets`, `public.characters`, and `public.elements` into standalone tables with dedicated junction tables (`asset_media`, `character_media`, `element_media`), ownership of media-bearing entities remained split across four separate Business Systems:

1. `src/systems/media/` owned `public.media`, upload policies, inspection (`sharp`), cloud storage, and `asset_media` linking. <!-- no-check -->
2. `src/systems/generation/` owned `public.assets` CRUD (`AssetRepository.js`, `AssetService.js`, `AssetMediaService.js`, `AssetAuthorizationService.js`, `assetsController.js` â€” originally named Workflow* and renamed in ADR-0015) alongside AI generation intake, BullMQ queue dispatch, and workers.
3. `src/systems/characters/` owned `public.characters` and `public.character_media` as a standalone top-level system (`#characters/api`, `#characters/tools`).
4. `src/systems/elements/` owned `public.elements` and `public.element_media` as a standalone top-level system (`#elements/api`, `#elements/tools`).

This 9-system split introduced constant cross-system plumbing between `media`, `generation`, `characters`, and `elements` for identical media-upload, storage-discard, ownership, and junction-linking concerns, while blurring `generation`'s responsibility between async AI orchestration and persistent Asset CRUD.

## Decision

We executed an Expandâ€“Contract consolidation reducing `src/systems/` from **9 Business Systems to 7 Business Systems** (`generation`, `models`, `billing`, `media`, `identity`, `workspace`, `workflow-engine`) with **zero database migrations** and **zero HTTP contract changes**:

1. **Nested Feature Modules Inside `src/systems/media/internal/`:** <!-- no-check -->
   - `internal/core/`: Shared media kernel (`MediaRepository.js`, `MediaService.js`, `MediaLifecycleService.js`, `MediaUploadService.js`, `ingestion/`, `storage/`, `controllers/mediaController.js`).
   - `internal/assets/`: Versioned asset containers & asset-media CRUD (`AssetRepository.js`, `AssetMediaRepository.js`, `AssetService.js`, `AssetMediaService.js`, `AssetAuthorizationService.js`, `AssetUploadService.js`, `assetDto.js`, `mediaGuards.js`, `controllers/assetsController.js` â€” renamed from Workflow* in ADR-0015). <!-- no-check -->
   - `internal/characters/`: Persistent character personas & reference media (`CharacterRepository.js`, `CharacterMediaRepository.js`, `CharacterService.js`, `CharacterMediaService.js`, `CharacterGenerationService.js`, `controllers/characterController.js`, `errors.js`). <!-- no-check -->
   - `internal/elements/`: Reusable visual reference elements & prompt resolution (`ElementRepository.js`, `ElementMediaRepository.js`, `ElementService.js`, `ElementMediaService.js`, `ElementAnalysisService.js`, `promptBuilderProService.js`, `middleware/elementUploadGuard.js`, `controllers/elementController.js`, `errors.js`). <!-- no-check -->
   - `internal/errors.js`: Shared Media domain error hierarchy.
2. **Mechanical Architecture Guardrails (`scripts/arch-check.cjs`):**
   - **Rule R10 (Media Sibling Module Isolation):** Feature modules under `src/systems/media/internal/` (`assets`, `characters`, `elements`) may import `src/systems/media/internal/core/**`, `src/systems/media/internal/errors.js`, and their own module files, but are strictly forbidden from cross-importing each other. <!-- no-check -->
   - **Rule R12 (Nested DB & Storage Confinement):** Allows `@supabase/supabase-js` and `#shared/db/supabase.js` strictly inside `src/systems/*/internal/(<module>/)?db/**` and `src/systems/*/internal/(<module>/)?storage/**` (excluding non-module folders `services`, `controllers`, `db`, `storage`, `ingestion`, `workers`, `middleware`).
   - **Rule R1 (Nested Controller Isolation):** Blocks direct DB/storage imports across `src/systems/*/internal/(<module>/)?controllers/**`.
3. **Unified Public Gateways & Contract Cleanup:**
   - `#media/api` (`src/systems/media/public/api.js`) exposes `mediaIngestRouter`, `assetsRouter`, `workflowsRouter` (Assets CRUD), `charactersRouter`, `elementRoutes`, and `createUploadMiddleware`. <!-- no-check -->
   - `#media/tools` (`src/systems/media/public/tools.js`) exposes all core media, asset, character, and element public services, repositories, DTO tools, and error classes. <!-- no-check -->
   - `#generation/tools` (`src/systems/generation/public/tools.js`) contracts to a sealed 5-export surface (`WorkflowDispatchService`, `GenerationService`, `GenerationRequestService`, `configureGeneration`, `startGenerationWorker`), and `#generation/api` (`src/systems/generation/public/api.js`) keeps only Generation's own routes with zero duplicate Asset CRUD mounts. <!-- no-check -->
   - Removed legacy `src/systems/characters/` and `src/systems/elements/` folders and removed `#characters/*` and `#elements/*` from `package.json#imports`.

## Alternatives Considered

1. **Keep 9 Top-Level Business Systems:** Rejected. Left `generation` owning `public.assets` CRUD and forced boilerplate `#characters/*` and `#elements/*` gateways whose primary responsibilities are media-bearing entity persistence and storage lifecycle.
2. **Flatten `assets`, `characters`, and `elements` directly into `src/systems/media/internal/{services,db,controllers}`:** Rejected. Mixing three independent entities into flat shared directories would erode domain boundaries and invite coupling between characters, elements, and assets. Enforcing sibling isolation via `Rule R10` preserves full modular decoupling inside a unified Media system. <!-- no-check -->

## Consequences

- `src/systems/` contains exactly 7 canonical Business Systems, and `package.json#imports` exposes only those 7 systems plus `#shared`.
- `generation` is focused cleanly on intake validation, BullMQ dispatch, workers, and read projections; `media` is the single system of record for raw media, storage, and all media-bearing entities (`assets`, `characters`, `elements`).
- Zero SQL schema changes (`supabase/` untouched) and 100% preserved HTTP endpoints (`/api/media/*`, `/api/assets/*`, `/api/workflows/*`, `/api/characters/*`, `/api/v2/elements/*`).
- **Refinement (`docs/adr/0014-media-peer-modules-and-media-tools-boundary.md`):** `internal/core/` was subsequently refactored into the pure peer module `internal/media/` with a single black-box `src/systems/media/internal/media/tools.js` boundary enforced by `Rule R10`, moving entity-specific upload policies, asset DB/HTTP concerns, and lifecycle helpers into their respective peer modules (`assets`, `characters`, `elements`) and thinning `public/tools.js` and `public/api.js` into pure composition barrels. <!-- no-check -->
