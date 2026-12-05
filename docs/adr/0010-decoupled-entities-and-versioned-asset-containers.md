---
status: accepted
---

# Decoupled Character/Element Entities and Versioned Asset Containers

## Context

Previously, `public.workflow` served two conflicting roles: it acted as the database container for generated/uploaded media (folders, favorites, Trash, primary media), while `workflow-engine` used the word `workflow` for DAG execution blueprints (`image-generation-v3`, `video-generation-v3`, etc.). Worse, `characters` and `element` were tightly coupled to `public.workflow` via synthetic `CHARACTER_SHEET` and `ELEMENT_SHEET` rows (`element` lacked its own `user_id` and `project_id`), `workflow_media` lacked explicit version numbering (`version_number`) and edit-parent lineage (`parent_media_id`), and `unlink_workflow_media_and_reap_orphan` counted remaining references in only one junction table.

## Decision

We executed an Expand–Contract architecture refactoring across Supabase, all 9 Business Systems, and the Studio frontend (`my-app`):

1. **Standalone First-Class Entities (`characters` & `element`):**
   - Added `user_id`, `project_id`, `is_favorited`, and `primary_media_id` to `public.element` (cleaning 13 legacy orphan rows), and dropped `characters.workflow_id` and `element.workflow_id`.
   - Introduced dedicated `public.character_media` and `public.element_media` junction tables with single-primary partial unique indexes, RLS enabled, `service_role`-only grants, and atomic attach/primary/unlink RPCs (consolidated into `supabase/migrations/20261205081500_baseline.sql`).
   - Added native standalone Element favorite (`PATCH /api/v2/elements/:id/like`) and cover (`PATCH /api/v2/elements/:id/primary-media`) endpoints and decoupled Character Sheet generation from container `workflow_id`.
   - Hardened `OwnershipService` resolvers in `src/container.js`: removed broad workflow fallbacks from `character` and `element`, added `element.project_id` ownership checks, and updated the `media` resolver to inspect all three junction tables (`asset_media`, `character_media`, `element_media`).

2. **Versioned Asset Containers (`public.assets` & `public.asset_media`):**
   - Renamed `public.workflow` to `public.assets` (`source_type IN ('upload', 'generation')`, `source_asset_id` lineage FK, `metadata jsonb`, preserved `folders` composite FK `assets_folder_same_project_fk` with `ON DELETE NO ACTION`) and `public.trash.workflow_id` to `public.trash.asset_id` (consolidated into `supabase/migrations/20261205081500_baseline.sql`).
   - Renamed `public.workflow_media` to `public.asset_media` (`asset_id`) with surrogate UUID PK, atomic `version_number` (`UNIQUE (asset_id, version_number)` and `UNIQUE (asset_id, media_id)`), `parent_media_id` edit-tree FK, `role IN ('original', 'output', 'edit')`, and single-primary partial unique index.
   - Deployed version-aware `*_asset_*` RPCs (`create_asset_placeholder_atomic`, `attach_asset_media`, `set_asset_primary_media`, `set_asset_primary_media_if_none`, `unlink_asset_media_and_reap_orphan`) and dropped superseded legacy `*_workflow_*` RPCs + unused V2 workflow run tables (`supabase/migrations/20261205081500_baseline.sql`).
   - Separated raw media deletion onto `DELETE /api/media/:id` while preserving temporary `/api/workflows/*` and dual-field JSON compatibility aliases so `my-app` operates with zero downtime until its dedicated Phase 3 route migration.
   - Eliminated the `WorkflowDispatchService` context key collision by passing `serverContext.assetId` for the target Asset container and reserving `workflowId` exclusively for `workflow-engine` DAG blueprints.

3. **3-Table Cross-Junction Orphan Reaping:**
   - Every unlink-and-reap RPC (`unlink_asset_media_and_reap_orphan`, `unlink_character_media_and_reap_orphan`, `unlink_element_media_and_reap_orphan`) acquires `media FOR UPDATE` and counts remaining references across **all three** junction tables (`asset_media`, `character_media`, `element_media`) before deleting a `public.media` row or storage object, allowing safe zero-duplication sharing of `media` across Assets, Characters, and Elements.

4. **Updates to Prior ADRs:**
   - _Updates ADR-0001 (`0001-folder-deletion-trashes-workflows.md`) & ADR-0002 (`0002-explicit-intent-bulk-delete.md`):_ Folders and `public.trash` now govern `public.assets` exclusively. Decoupled `Characters` and `Elements` live outside folders and `public.trash` and delete directly (consistent with ADR-0002's existing direct-delete rule for standalone entities) while protected by 3-table cross-junction orphan reaping.
   - _Preserves ADR-0003 (`0003-in-place-image-edits.md`):_ In-place edits retain server-resolved primary media, immediate `is_primary = true` swap, and server-locked models while recording `version_number` and `parent_media_id` in `public.asset_media`.

## Consequences

- `workflow` now unambiguously refers to `workflow-engine` DAG blueprints and execution runs; `assets` / `asset_media` model versioned creative containers cleanly for Studio and future multi-app extensions (Clips, Timelines/Compositions).
- Shared `public.media` records can be safely attached across Assets, Characters, and Elements without storage duplication or accidental cascade deletion.
- Temporary `/api/workflows/*` routes and dual JSON fields (`workflows`/`assets`, `workflow_id`/`asset_id`) remain in place for zero-downtime `my-app` compatibility and can be removed cleanly after `my-app` migrates to canonical `/api/assets/*` and `/api/media/:id`.
