# ADR-0011: Collapse `public.trash` into `assets.deleted_at`, Pluralize `elements`, and Deduplicate Orphan Reaping

- **Status:** Accepted
- **Date:** 2026-12-05
- **Supersedes / Updates:** Updates `docs/adr/0001-folder-deletion-trashes-workflows.md`, `docs/adr/0002-explicit-intent-bulk-delete.md`, and `docs/adr/0010-decoupled-entities-and-versioned-asset-containers.md`

## Context

After decoupling Characters and Elements into standalone tables (ADR-0010), `public.trash` held a 1:1 relation solely with `public.assets` (`asset_id UNIQUE`). Maintaining a separate `trash` table forced every active asset reader (`AssetRepository.findByProject` [formerly WorkflowRepository, renamed in ADR-0015], `findByProjectsPaginated`, `findByIdInProjects`, `listProjectAssets`, `FolderRepository.countAssetsByFolder`) to perform a second query and created an unnecessary cross-system dependency from `generation` (`AssetRepository`) into `workspace` (`TrashRepository`).

Additionally, `public.element` used singular naming while every sibling entity table used plural naming (`characters`, `assets`, `folders`, `wallets`), and the three `unlink_*_and_reap_orphan` Postgres RPCs duplicated identical 3-table orphan-counting and `public.media` reaping logic.

## Decision

1. **Collapse `public.trash` into `public.assets.deleted_at`:**
   - Added nullable `deleted_at timestamptz` to `public.assets` with partial indexes (`idx_assets_active_project`, `idx_assets_trashed_user`, `idx_assets_trashed_project`), backfilled all existing trash rows losslessly, and dropped `public.trash` and the obsolete TrashRepository.
   - `AssetRepository` (formerly WorkflowRepository, renamed in ADR-0015) owns soft-delete mutations (`softDeleteAsset`, `softDeleteAssets`, `restoreAsset`, `restoreAssets`, `findTrashedAssetIds`) directly on `public.assets.deleted_at` and filters active/trashed records in a single SQL query (eliminating the `generation -> workspace` cross-system import).
   - `TrashService` and `FolderService` preserve exact HTTP contracts (`/api/trash/*`, `/api/workspace/bulk-delete`, `DELETE /api/folders/:id`) and idempotent semantics (`WHERE deleted_at IS NULL` preserves existing `deleted_at` timestamps).
2. **Keep `character_media` and `element_media` Separate + Deduplicate SQL Reaping:**
   - Retained separate `public.character_media` and `public.element_media` tables so Postgres enforces native foreign keys to `public.characters(id)` and `public.elements(id)`.
   - Extracted shared internal SQL helper `public.reap_media_if_orphan(p_media_id uuid)` invoked by `unlink_asset_media_and_reap_orphan`, `unlink_character_media_and_reap_orphan`, and `unlink_element_media_and_reap_orphan`.
3. **Rename `public.element` to `public.elements`:**
   - Renamed the table to `public.elements`, updated all element RPCs, `ElementRepository.js`, and `ElementMediaRepository.js` with zero API DTO changes.
