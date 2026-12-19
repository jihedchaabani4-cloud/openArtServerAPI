# ADR-0014: Equal Media Peer Modules (`media`, `assets`, `characters`, `elements`) and Black-Box `internal/media/tools.js` Boundary

- **Status:** Accepted
- **Date:** 2026-12-09
- **Supersedes / Updates:** Updates `docs/adr/0012-consolidate-media-bearing-entities-into-media-system.md`, `docs/architecture/ARCHITECTURE_RULES.md`, `docs/architecture/SYSTEMS_ARCHITECTURE.md`, and `docs/agents/GLOSSARY.md`

## Context

After ADR-0012 consolidated `assets`, `characters`, and `elements` under System 4 (`src/systems/media/`) alongside `internal/core/`, four structural leaks remained inside the Media system: <!-- no-check -->

1. **Asymmetric `core/` Leakage into `assets` & Entity Concerns:** `src/systems/media/internal/core/` was meant to be an entity-agnostic media kernel, yet `MediaRepository.js` queried `asset_media` / `workflow_id` junction concerns directly, `mediaController.js` handled asset upload/move/delete HTTP endpoints, `UploadPolicy.js` hardcoded character and element presets, and `saveTypes.js` still carried dead `ELEMENT_SHEET` entries. <!-- no-check -->
2. **Unrestricted Deep Imports into `core/*`:** Under the previous `Rule R10`, `assets`, `characters`, and `elements` were exempt from importing any internal file under `core/**` (including `mediaClient.js`, `MediaRepository.js`, `UploadPolicy.js`, `StorageService.js`, and `MediaLifecycleService.js`), preventing `internal/media` from evolving as a true black-box module.
3. **Bloated Public Gateway (`public/tools.js` at 1,573 lines):** `src/systems/media/public/tools.js` held 1,573 lines of mixed media, asset, character, and element orchestration, duplicated lifecycle logic, and multer middleware construction inline in `src/systems/media/public/api.js`. <!-- no-check -->
4. **Fragmented Error Hierarchy:** Ingestion errors (`ValidationError`, `UploadError`, `QuotaError`) in `src/systems/media/internal/errors.js` did not extend the unified `MediaError` (`AppError`) hierarchy. <!-- no-check -->

## Decision

We restructured `src/systems/media/internal/` into **4 equal black-box peer modules** (`media`, `assets`, `characters`, `elements`) with a mechanically enforced single internal entrypoint (`src/systems/media/internal/media/tools.js`) and thin public composition barrelsâ€”with **zero SQL schema migrations** and **zero HTTP or `#media/tools` contract regressions**: <!-- no-check -->

1. **Four Equal Peer Modules (`internal/{media,assets,characters,elements}`):**
   - Replaced `internal/core/` with the pure peer module `src/systems/media/internal/media/`, strictly owning `public.media`, object storage (`storage/`), multimodal ingestion (`ingestion/`), and media upload middleware (`src/systems/media/internal/media/middleware/uploadMiddleware.js`). <!-- no-check -->
   - Purified `src/systems/media/internal/media/db/MediaRepository.js` to query `public.media` exclusively (zero `asset_media`, `character_media`, or `element_media` queries), providing pure row CRUD, `reapIfOrphan`, and `failPendingMediaByIds`. <!-- no-check -->
   - Kept `src/systems/media/internal/media/ingestion/UploadPolicy.js` strictly generic (`DEFAULT_UPLOAD_POLICY`, `GENERATED_OUTPUT_UPLOAD_POLICY`, `AUDIO_UPLOAD_POLICY`, `CLIP_VIDEO_UPLOAD_POLICY`, and the `createUploadPolicy` factory) and cleaned `src/systems/media/internal/media/services/saveTypes.js` (removing dead `ELEMENT_SHEET`). <!-- no-check -->
   - Extracted HTTP-free `src/systems/media/internal/media/tools.js` as the single internal entrypoint for pure media operations, and moved asset-specific HTTP handlers (`handleMediaIngest`, `handleAssetUpload`, `handleDeleteMedia`, `handleMoveToFolder`) into `src/systems/media/internal/assets/controllers/assetMediaController.js` while keeping `src/systems/media/internal/media/controllers/mediaController.js` pure to owned-media reads. <!-- no-check -->
2. **Entity-Owned Policies, DB Clients & Peer `tools.js` Entrypoints:**
   - `internal/assets/`: Added local `src/systems/media/internal/assets/db/assetClient.js` (removing `assets/db/*` dependence on `mediaClient.js`), moved asset-scoped `asset_media` repository queries into `src/systems/media/internal/assets/db/AssetMediaRepository.js` (formerly WorkflowMediaRepository.js, renamed in ADR-0015), and added `src/systems/media/internal/assets/tools.js`. <!-- no-check -->
   - `internal/characters/`: Added entity-owned `src/systems/media/internal/characters/policies.js` (`CHARACTER_SHEET_UPLOAD_POLICY`, `CHARACTER_DETAIL_UPLOAD_POLICY` built via `createUploadPolicy`) and `src/systems/media/internal/characters/tools.js`. <!-- no-check -->
   - `internal/elements/`: Added entity-owned `src/systems/media/internal/elements/policies.js` (`ELEMENT_REFERENCE_UPLOAD_POLICY` built via `createUploadPolicy`) and `src/systems/media/internal/elements/tools.js`. <!-- no-check -->
   - Rewired all peer-module callers (`assets`, `characters`, `elements`) to import pure media primitives exclusively through `src/systems/media/internal/media/tools.js`. <!-- no-check -->
3. **Mechanical Black-Box Boundary Locked in `scripts/arch-check.cjs` (`Rule R10` & `Rule R13`):**
   - **Rule R10 (`isMediaSiblingModuleViolation`):** `assets`, `characters`, and `elements` may import **only** `src/systems/media/internal/media/tools.js`, `src/systems/media/internal/errors.js`, and their own module files. Deep imports into `internal/media/*` subpaths and cross-imports between peer modules fail the build immediately. `src/systems/media/internal/media/**` is strictly forbidden from importing any peer module. <!-- no-check -->
   - **Rule R13 (`checkRuleR13`):** Confines `express`, `multer`, and `cookie-parser` strictly to `public/api.js` and `internal/(<module>/)?middleware/` (allowing `src/systems/media/internal/media/middleware/uploadMiddleware.js` and `src/systems/media/internal/elements/middleware/elementUploadGuard.js` while keeping `tools.js` and `services/` strictly web-framework-free). <!-- no-check -->
   - Covered both positive and negative boundary cases in `tests/architecture/archRules.test.js`.
4. **Unified `MediaError` (`AppError`) Hierarchy:**
   - Unified `ValidationError`, `UploadError`, and `QuotaError` in `src/systems/media/internal/errors.js` to extend `MediaError` (and therefore `AppError`), preserving backward-compatible `statusCode`, `code`, `errorCode`, and `safeMessage` properties. <!-- no-check -->
5. **Thin Sealed Public Gateways (`public/tools.js` & `public/api.js`):**
   - Thinned `src/systems/media/public/tools.js` from 1,573 lines to ~226 lines as a pure composition barrel over the 4 peer `tools.js` entrypoints (`media`, `assets`, `characters`, `elements`) plus `internal/errors.js`, preserving all **83** sealed `#media/tools` exports identically. <!-- no-check -->
   - Thinned `src/systems/media/public/api.js` to ~109 lines wiring `createUploadMiddleware` (from `src/systems/media/internal/media/middleware/uploadMiddleware.js`), peer policies, and peer controllers, preserving all **6** sealed `#media/api` exports (`assetsRouter`, `charactersRouter`, `createUploadMiddleware`, `elementRoutes`, `mediaIngestRouter`, `workflowsRouter`). <!-- no-check -->

## Alternatives Considered

1. **Keep `internal/core/` Open to Deep Subpath Imports from Peer Modules:** Rejected. Allowed repositories and services in `assets`, `characters`, and `elements` to couple directly to `media` internals (`mediaClient.js`, `MediaRepository.js`, `UploadPolicy.js`), eroding encapsulation and encouraging bidirectional leakage.
2. **Split `media`, `assets`, `characters`, and `elements` Back into 4 Top-Level Business Systems:** Rejected. Re-introduces the 9-system cross-boundary plumbing that ADR-0012 eliminated; equal peer modules inside System 4 with a mechanical `Rule R10` black-box boundary achieve the same isolation without duplicating `#imports` gateways or container wiring.
3. **Break or Rename `#media/tools` (83 exports) and `#media/api` (6 exports) Simultaneously:** Rejected. Keeping the sealed public contract 100% stable allows all other 6 Business Systems (`generation`, `workspace`, `identity`, `workflow-engine`, etc.) and 345 test suites to continue functioning with zero external API breakage.

## Consequences

- `src/systems/media/internal/` has 4 symmetric, isolated peer modules (`media`, `assets`, `characters`, `elements`) with zero `internal/core/` directory and zero duplicated lifecycle logic. <!-- no-check -->
- `internal/media/` is a pure, entity-agnostic black box (`public.media` only) whose internal layout can evolve safely behind `src/systems/media/internal/media/tools.js`. <!-- no-check -->
- `src/systems/media/public/tools.js` (~226 lines) and `src/systems/media/public/api.js` (~109 lines) are easy to audit and maintain while keeping the sealed 83-export `#media/tools` and 6-export `#media/api` contracts unchanged. <!-- no-check -->
- `scripts/arch-check.cjs` mechanically prevents regression back to deep `internal/media/*` imports, sibling cross-imports, or `internal/media/**` back-imports (`arch-baseline.json` remains `{}`).

## Verification

- Full quality gate (`npm run gate`) passes with zero exceptions:
  - `npm run arch`: `0` violations across `R1`â€“`R18` and file/system Tarjan SCC cycle detection (`arch-baseline.json` = `{}`).
  - `npm run catalog`: `docs/agents/service-catalog.md` synchronized with `0` diff.
  - `node scripts/check-doc-paths.cjs`: `0` missing file references across all markdown docs (`AGENTS.md`, `CLAUDE.md`, `docs/**`).
  - Secrets scan: PASS.
  - `npm test`: 100% PASS (`0` failed, `0` skipped).
- `AGENTS.md` and `CLAUDE.md` verified 100% byte-identical.
