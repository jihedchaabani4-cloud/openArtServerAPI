# ADR-0013: Domain-True Media Relations (`asset_media`, `character_media`, `element_media`) and Black-Box Workspace Delegation

- **Status:** Accepted
- **Date:** 2026-12-09
- **Supersedes / Updates:** Updates `docs/adr/0010-decoupled-entities-and-versioned-asset-containers.md`, `docs/adr/0012-consolidate-media-bearing-entities-into-media-system.md`, `docs/agents/GLOSSARY.md`, and `docs/architecture/SYSTEMS_ARCHITECTURE.md`

## Context

After ADR-0010 introduced dedicated junction tables (`public.asset_media`, `public.character_media`, `public.element_media`) and ADR-0012 consolidated all three media-bearing entity modules inside System 4 (`src/systems/media/internal/{assets,characters,elements}`), all three junction tables still shared one generic `is_primary` boolean (and `element_media` carried a `role` column). In reality, the three entities represent fundamentally different domain concepts: <!-- no-check -->

1. **Assets (`public.asset_media`)** hold versioned creative iterations (`version_number`, `parent_media_id`) where users can freely switch back to and pin any historical version, so an explicit `is_primary` flag is genuinely required.
2. **Characters (`public.character_media`)** model typed media attachments (`sheet` for turnaround sheets and `detail` for reference photos). Maintaining a separate `is_primary` boolean plus dedicated primary-media RPCs duplicated sheet identity, invited state drift, and conflicted with deterministic latest-sheet selection.
3. **Elements (`public.element_media`)** hold a flat collection of up to 6 equal reference images with at most one optional thumbnail cover. Carrying both `role` (`reference`/`sheet`) and `is_primary` plus dead element-sheet upload paths added misleading vocabulary and unnecessary surface area.
4. **Workspace Read Coupling:** `src/systems/workspace/internal/services/ProjectReadService.js` inspected raw `character_media` and `element_media` junction columns (`is_primary`, `role`) directly instead of consuming Characters and Elements as isolated black-box modules through `#media/tools`. <!-- no-check -->

## Decision

We aligned each media-bearing module's Postgres schema, RPCs, repositories, services, HTTP routes, and DTOs with its true domain semanticsâ€”with zero frontend compatibility hacksâ€”while enforcing black-box Workspace delegation across System 4 (`media`) and System 6 (`workspace`) (`supabase/migrations/20261209120000_simplify_character_role_and_element_cover.sql`):

1. **Assets (`public.asset_media`) â€” Versioned Primary Pinning Preserved Unchanged:**
   - Kept `public.asset_media` schema, partial unique index, `version_number`, `parent_media_id`, `role IN ('original', 'output', 'edit')`, `is_primary`, all `*_asset_*` RPCs, and `PATCH /api/workflows/:id/primary-media` completely untouched so users can continue pinning and switching back to any historical version (preserving ADR-0003 and ADR-0010).

2. **Characters (`public.character_media`) â€” Pure Typed Relation (`role` Only, Zero `is_primary`):**
   - Dropped `idx_character_media_single_primary`, `character_media.is_primary`, `set_character_primary_media`, and `set_character_primary_media_if_none`.
   - Narrowed `character_media_role_check` to `role IN ('sheet', 'detail')`.
   - Replaced `attach_character_media(uuid, uuid, text, integer)` so re-attaching an existing media item with `p_role = 'sheet'` atomically promotes its `role = 'sheet'` and refreshes `created_at = now()`; updated `unlink_character_media_and_reap_orphan(uuid, uuid, text)` to remove `is_primary`/`was_primary`.
   - Added pure black-box helpers in `src/systems/media/internal/characters/services/characterMediaDto.js` (`formatCharacterMediaItem`, `resolveCharacterSheetMedia`) selecting the active sheet as the latest non-failed `role = 'sheet'` attachment ordered by `created_at DESC` (with deterministic fallback to the latest `sheet` if all failed, and `null` when no sheet exists). <!-- no-check -->
   - Character DTOs expose truthful `sheet_media_id`, `sheet_media_url`, and per-media `role` (`'sheet' | 'detail'`) with zero `is_primary` or `primary_media_*` fields.

3. **Elements (`public.element_media`) â€” Pure Cover Model (`is_cover` Only, Zero `role`, Flat Max 6):**
   - Dropped `element_media_role_check` and `element_media.role`; renamed `element_media.is_primary` to `is_cover` and replaced `idx_element_media_single_primary` with partial unique index `idx_element_media_single_cover ON public.element_media (element_id) WHERE (is_cover = true)`.
   - Replaced Element RPCs with cover-native signatures: `attach_element_media(uuid, uuid, integer DEFAULT 6, boolean DEFAULT true)` enforcing a flat maximum of 6 images per element and optional auto-cover on first image, `set_element_cover_media(uuid, uuid)`, `set_element_cover_media_if_none(uuid, uuid)`, and `unlink_element_media_and_reap_orphan(uuid, uuid)` returning `was_cover` (with **no auto-promotion** when deleting the cover image).
   - Removed dead element-sheet upload policy (`ELEMENT_SHEET_UPLOAD_POLICY`) and `setSheetMedia` service paths; standardized the HTTP mutation route on canonical `PATCH /api/v2/elements/:id/cover` (removing `/primary-media` aliases) and updated `preUploadElementCapacityGuard` in `src/systems/media/internal/elements/middleware/elementUploadGuard.js` to enforce the flat max-6 quota. <!-- no-check -->
   - Added pure black-box helpers in `src/systems/media/internal/elements/services/elementMediaDto.js` (`formatElementMediaItem`, `resolveElementCoverMedia`) exposing truthful `cover_media_id`, `cover_media_url`, and per-media `is_cover` with zero `role`, `is_primary`, or `primary_media_*` fields. <!-- no-check -->

4. **Black-Box Module & Workspace Delegation:**
   - Exported `formatCharacterMediaItem`, `resolveCharacterSheetMedia`, `formatElementMediaItem`, and `resolveElementCoverMedia` on `#media/tools` (`src/systems/media/public/tools.js`). <!-- no-check -->
   - Refactored `src/systems/workspace/internal/services/ProjectReadService.js` to delegate all Character and Element media formatting and sheet/cover resolution exclusively to those `#media/tools` helpers so `workspace` never encodes `character_media` or `element_media` selection rules locally. <!-- no-check -->
   - Preserved mechanical sibling module isolation (`Rule R10` in `scripts/arch-check.cjs`) across `media/internal/{assets,characters,elements}` and zero circular dependencies (`Rule R14`).

5. **Zero Frontend Compatibility Hacks & Preserved Orphan Reaping:**
   - Refused to emit synthetic `is_primary`, `primary_media_id`, or `/primary-media` aliases on Characters or Elements in the backend; frontend integration (`my-app`) will adopt the honest backend contract cleanly in a dedicated follow-up.
   - Preserved shared 3-table orphan reaping (`public.reap_media_if_orphan`) unchanged across `asset_media`, `character_media`, and `element_media`.

## Alternatives Considered

1. **Keep `is_primary` on All Three Junction Tables for Uniformity:** Rejected. Forced non-existent domain semantics onto Characters (which have typed `sheet` vs `detail` relations) and masked Element cover thumbnails behind generic primary terminology, while requiring extra RPCs and state synchronization.
2. **Emit Legacy `is_primary` / `primary_media_id` Compatibility Aliases in Character and Element DTOs:** Rejected. Perpetuates dishonest contracts and dual-field bloat inside the backend; separating backend contract cleanliness from frontend adoption keeps each module minimal and truthful.
3. **Auto-Promote Another Element Image on Cover Deletion:** Rejected. Cover choice is an explicit user presentation decision; unlinking the cover returns `was_cover: true` and leaves `cover_media_id: null` until explicitly set via `PATCH /api/v2/elements/:id/cover`.

## Consequences

- Each of the three media-bearing entities in System 4 (`media`) has one crisp, non-overlapping relational model: `asset_media` (`version_number` + `parent_media_id` + `is_primary`), `character_media` (`role IN ('sheet', 'detail')`), and `element_media` (`is_cover` + flat max 6).
- `workspace` (`ProjectReadService.js`) treats Characters and Elements as true black boxes via `#media/tools`, preventing junction-schema leakage across system boundaries. <!-- no-check -->
- Live Supabase schema and local migrations (`supabase/migrations/20261209120000_simplify_character_role_and_element_cover.sql`) remain 1:1 synchronized with zero data loss and 3-table orphan safety intact.

## Verification

- Applied `supabase/migrations/20261209120000_simplify_character_role_and_element_cover.sql` to the linked Supabase project and verified 100% local/remote migration sync (`supabase migration list --linked`).
- Verified full quality gate (`npm run gate`): `scripts/arch-check.cjs` (`R1`â€“`R18` + cycle detector, 0 violations, `arch-baseline.json` = `{}`), `npm run catalog`, `scripts/check-doc-paths.cjs`, secrets scan, and full hermetic `npm test` suite (0 failures, 0 skipped).
