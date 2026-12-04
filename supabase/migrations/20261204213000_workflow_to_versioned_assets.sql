-- Migration: 20261204213000_workflow_to_versioned_assets.sql
-- Ticket:    #11 (T5: DB Contract — Drop Sheet Workflows & Upgrade workflow -> assets + Versioned asset_media)
-- Spec:      #6 (Decouple Characters & Elements and Upgrade Workflow Container to Versioned Assets)
--
-- Description:
--   Atomic transactional migration finalizing Phase 1 DB contraction and executing
--   the Phase 2 versioned Asset container upgrade:
--     1. Phase 1 DB Contraction:
--        - Assert live character_media and element_media fully cover all legacy sheet
--          workflows and that zero sheet workflows are in public.trash.
--        - Delete legacy CHARACTER_SHEET / ELEMENT_SHEET / CHARACTER rows from
--          public.workflow (cascading only their workflow_media links while preserving
--          all public.media rows, including the 2 shared media rows).
--        - Drop characters.characters_workflow_id_fkey & characters.workflow_id, and
--          drop element.element_workflow_id_fkey & element.workflow_id.
--     2. Rename & Upgrade public.workflow -> public.assets:
--        - Rename table to public.assets.
--        - Replace workflow_type with source_type text NOT NULL CHECK (source_type IN ('upload', 'generation')).
--        - Add source_asset_id uuid NULL REFERENCES public.assets(id) ON DELETE SET NULL + partial index.
--        - Add metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object').
--        - Preserve folders composite FK (ON DELETE NO ACTION) and project_id cascade FK;
--          rename constraints & indexes cleanly; enable RLS and enforce service_role-only grants.
--     3. Rename & Upgrade public.workflow_media -> public.asset_media:
--        - Rename table to public.asset_media and column workflow_id -> asset_id.
--        - Add surrogate id uuid PRIMARY KEY DEFAULT gen_random_uuid().
--        - Add version_number integer NOT NULL CHECK (version_number >= 1), backfill contiguously
--          per asset_id ordered by (created_at ASC, media_id ASC), add UNIQUE (asset_id, version_number)
--          and UNIQUE (asset_id, media_id).
--        - Add parent_media_id uuid NULL REFERENCES public.media(id) ON DELETE SET NULL, backfill
--          safely from media.generation_config->>'source_media_id', and add partial index.
--        - Tighten role CHECK to ('original', 'output', 'edit') and metadata object CHECK.
--        - Rename FKs & indexes cleanly; enforce RLS and service_role-only grants.
--     4. Rename public.trash.workflow_id -> public.trash.asset_id (+ FK & unique constraint).
--     5. Deploy version-aware *_asset_* RPCs & update 3-table entity unlink RPCs to query
--        public.asset_media (all SET search_path = public, pg_temp & service_role-only EXECUTE).
--     6. Reload PostgREST schema cache.

BEGIN;

-- =============================================================================
-- 1. Phase 1 DB Contraction (Verify Entity Media Coverage & Drop Sheet Coupling)
-- =============================================================================

DO $$
DECLARE
    v_char_media_count    BIGINT;
    v_elem_media_count    BIGINT;
    v_missing_char_media  BIGINT;
    v_missing_elem_media  BIGINT;
    v_trashed_sheet_count BIGINT;
BEGIN
    SELECT count(*) INTO v_char_media_count FROM public.character_media;
    SELECT count(*) INTO v_elem_media_count FROM public.element_media;

    IF v_char_media_count = 0 THEN
        RAISE EXCEPTION 'Contraction aborted: public.character_media is empty; expected backfilled rows before dropping CHARACTER_SHEET workflows';
    END IF;

    IF v_elem_media_count = 0 THEN
        RAISE EXCEPTION 'Contraction aborted: public.element_media is empty; expected backfilled rows before dropping ELEMENT_SHEET workflows';
    END IF;

    -- Ensure every legacy character sheet media link is already persisted in public.character_media
    SELECT count(*)
    INTO v_missing_char_media
    FROM public.characters c
    JOIN public.workflow_media wm
      ON wm.workflow_id = c.workflow_id
    WHERE c.workflow_id IS NOT NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.character_media cm
          WHERE cm.character_id = c.id
            AND cm.media_id = wm.media_id
      );

    IF v_missing_char_media > 0 THEN
        RAISE EXCEPTION 'Contraction aborted: % character workflow_media rows missing from public.character_media', v_missing_char_media;
    END IF;

    -- Ensure every legacy element sheet media link is already persisted in public.element_media
    SELECT count(*)
    INTO v_missing_elem_media
    FROM public.element e
    JOIN public.workflow_media wm
      ON wm.workflow_id = e.workflow_id
    WHERE e.workflow_id IS NOT NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.element_media em
          WHERE em.element_id = e.id
            AND em.media_id = wm.media_id
      );

    IF v_missing_elem_media > 0 THEN
        RAISE EXCEPTION 'Contraction aborted: % element workflow_media rows missing from public.element_media', v_missing_elem_media;
    END IF;

    -- Ensure no legacy sheet workflows exist in public.trash
    SELECT count(*)
    INTO v_trashed_sheet_count
    FROM public.trash t
    JOIN public.workflow w
      ON w.id = t.workflow_id
    WHERE w.workflow_type IN ('CHARACTER_SHEET', 'ELEMENT_SHEET', 'CHARACTER');

    IF v_trashed_sheet_count > 0 THEN
        RAISE EXCEPTION 'Contraction aborted: % legacy sheet workflows still referenced in public.trash', v_trashed_sheet_count;
    END IF;
END $$;

-- Delete legacy entity-sheet container rows from public.workflow.
-- Cascades ONLY their workflow_media links; public.media (including shared rows),
-- public.character_media, and public.element_media remain completely intact.
DELETE FROM public.workflow
WHERE workflow_type IN ('CHARACTER_SHEET', 'ELEMENT_SHEET', 'CHARACTER');

-- Drop legacy workflow_id foreign keys and columns from public.characters and public.element
ALTER TABLE public.characters
    DROP CONSTRAINT IF EXISTS characters_workflow_id_fkey,
    DROP COLUMN IF EXISTS workflow_id;

ALTER TABLE public.element
    DROP CONSTRAINT IF EXISTS element_workflow_id_fkey,
    DROP COLUMN IF EXISTS workflow_id;

-- =============================================================================
-- 2. Rename & Upgrade public.workflow -> public.assets
-- =============================================================================

-- Verify only container workflow types remain before renaming & backfilling source_type
DO $$
DECLARE
    v_unexpected_types BIGINT;
BEGIN
    SELECT count(*)
    INTO v_unexpected_types
    FROM public.workflow
    WHERE LOWER(workflow_type) NOT IN ('upload', 'generation');

    IF v_unexpected_types > 0 THEN
        RAISE EXCEPTION 'Upgrade aborted: % workflow rows have unexpected workflow_type outside (upload, generation)', v_unexpected_types;
    END IF;
END $$;

ALTER TABLE public.workflow RENAME TO assets;

-- Add versioned asset container columns (source_type nullable first for backfill)
ALTER TABLE public.assets
    ADD COLUMN source_type     text,
    ADD COLUMN source_asset_id uuid NULL,
    ADD COLUMN metadata        jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Backfill source_type from legacy workflow_type
UPDATE public.assets
SET source_type = LOWER(workflow_type)
WHERE source_type IS NULL;

-- Enforce NOT NULL, defaults, CHECK constraints, and lineage FK on public.assets
ALTER TABLE public.assets
    ALTER COLUMN source_type SET DEFAULT 'generation',
    ALTER COLUMN source_type SET NOT NULL,
    ADD CONSTRAINT assets_source_type_check
        CHECK (source_type IN ('upload', 'generation')),
    ADD CONSTRAINT assets_source_asset_id_fkey
        FOREIGN KEY (source_asset_id)
        REFERENCES public.assets(id)
        ON DELETE SET NULL,
    ADD CONSTRAINT assets_source_asset_no_self_ref_check
        CHECK (source_asset_id IS NULL OR source_asset_id <> id),
    ADD CONSTRAINT assets_metadata_object_check
        CHECK (jsonb_typeof(metadata) = 'object');

-- Drop legacy workflow_type check constraint and column
ALTER TABLE public.assets
    DROP CONSTRAINT IF EXISTS workflow_workflow_type_check,
    DROP COLUMN workflow_type;

-- Rename existing constraints cleanly (PK rename also renames backing index -> assets_pkey;
-- folders composite FK keeps ON DELETE NO ACTION intact)
ALTER TABLE public.assets RENAME CONSTRAINT workflow_pkey TO assets_pkey;
ALTER TABLE public.assets RENAME CONSTRAINT workflow_project_id_fkey TO assets_project_id_fkey;
ALTER TABLE public.assets RENAME CONSTRAINT workflow_folder_same_project_fk TO assets_folder_same_project_fk;

-- Rename existing indexes and add partial lineage index
ALTER INDEX public.idx_workflow_project RENAME TO idx_assets_project;
ALTER INDEX public.idx_workflow_user_id RENAME TO idx_assets_user_id;
ALTER INDEX public.workflow_project_folder_idx RENAME TO idx_assets_project_folder;

CREATE INDEX IF NOT EXISTS idx_assets_source_asset_id
    ON public.assets (source_asset_id)
    WHERE source_asset_id IS NOT NULL;

-- Harden RLS & privileges on public.assets (service_role-only)
ALTER TABLE public.assets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.assets FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.assets TO service_role;

COMMENT ON TABLE public.assets IS
    'Versioned creative asset container (upload or generation) supporting folders, favorites, trash, container metadata, and asset-to-asset lineage (source_asset_id).';
COMMENT ON COLUMN public.assets.source_type IS
    'Origin of the asset container: upload or generation.';
COMMENT ON COLUMN public.assets.source_asset_id IS
    'Optional lineage pointer to the source asset from which this asset was derived (e.g. Image-to-Video).';
COMMENT ON COLUMN public.assets.metadata IS
    'Container-level extensible JSONB object metadata.';

-- =============================================================================
-- 3. Rename & Upgrade public.workflow_media -> public.asset_media
-- =============================================================================

ALTER TABLE public.workflow_media RENAME TO asset_media;
ALTER TABLE public.asset_media RENAME COLUMN workflow_id TO asset_id;

-- Add surrogate UUID primary key and swap PK off legacy (workflow_id, media_id, role)
ALTER TABLE public.asset_media
    ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid();

ALTER TABLE public.asset_media
    DROP CONSTRAINT workflow_media_pkey,
    ADD CONSTRAINT asset_media_pkey PRIMARY KEY (id);

-- Add version_number and backfill contiguously per asset_id ordered by (created_at ASC, media_id ASC)
ALTER TABLE public.asset_media
    ADD COLUMN version_number integer;

WITH ranked AS (
    SELECT
        id,
        ROW_NUMBER() OVER (
            PARTITION BY asset_id
            ORDER BY created_at ASC, media_id ASC
        )::integer AS rn
    FROM public.asset_media
)
UPDATE public.asset_media am
SET version_number = r.rn
FROM ranked r
WHERE am.id = r.id;

ALTER TABLE public.asset_media
    ALTER COLUMN version_number SET NOT NULL,
    ADD CONSTRAINT asset_media_version_number_check
        CHECK (version_number >= 1),
    ADD CONSTRAINT asset_media_asset_version_uq
        UNIQUE (asset_id, version_number),
    ADD CONSTRAINT asset_media_asset_media_uq
        UNIQUE (asset_id, media_id);

-- Add parent_media_id lineage column & backfill safely from media.generation_config->>'source_media_id'
ALTER TABLE public.asset_media
    ADD COLUMN parent_media_id uuid NULL;

ALTER TABLE public.asset_media
    ADD CONSTRAINT asset_media_parent_media_id_fkey
        FOREIGN KEY (parent_media_id)
        REFERENCES public.media(id)
        ON DELETE SET NULL,
    ADD CONSTRAINT asset_media_parent_no_self_ref_check
        CHECK (parent_media_id IS NULL OR parent_media_id <> media_id);

UPDATE public.asset_media am
SET parent_media_id = (m.generation_config->>'source_media_id')::uuid
FROM public.media m
WHERE am.media_id = m.id
  AND m.generation_config IS NOT NULL
  AND jsonb_typeof(m.generation_config) = 'object'
  AND (m.generation_config->>'source_media_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND (m.generation_config->>'source_media_id')::uuid <> am.media_id
  AND EXISTS (
      SELECT 1
      FROM public.media pm
      WHERE pm.id = (m.generation_config->>'source_media_id')::uuid
  );

CREATE INDEX IF NOT EXISTS idx_asset_media_parent_media_id
    ON public.asset_media (parent_media_id)
    WHERE parent_media_id IS NOT NULL;

-- Normalize any stray non-asset roles or non-object metadata before tightening CHECK constraints
UPDATE public.asset_media
SET role = 'output'
WHERE role NOT IN ('original', 'output', 'edit');

UPDATE public.asset_media
SET metadata = '{}'::jsonb
WHERE metadata IS NULL OR jsonb_typeof(metadata) <> 'object';

ALTER TABLE public.asset_media
    DROP CONSTRAINT IF EXISTS workflow_media_role_check,
    ADD CONSTRAINT asset_media_role_check
        CHECK (role IN ('original', 'output', 'edit')),
    ADD CONSTRAINT asset_media_metadata_object_check
        CHECK (jsonb_typeof(metadata) = 'object');

-- Rename existing foreign keys & indexes cleanly
ALTER TABLE public.asset_media RENAME CONSTRAINT workflow_media_workflow_id_fkey TO asset_media_asset_id_fkey;
ALTER TABLE public.asset_media RENAME CONSTRAINT workflow_media_media_id_fkey TO asset_media_media_id_fkey;

ALTER INDEX public.idx_workflow_media_single_primary RENAME TO idx_asset_media_single_primary;
ALTER INDEX public.workflow_media_workflow_id_idx RENAME TO idx_asset_media_asset_created;
ALTER INDEX public.workflow_media_media_id_idx RENAME TO idx_asset_media_media_id;
ALTER INDEX public.workflow_media_role_idx RENAME TO idx_asset_media_role;

-- Harden RLS & privileges on public.asset_media (service_role-only)
ALTER TABLE public.asset_media ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.asset_media FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.asset_media TO service_role;

COMMENT ON TABLE public.asset_media IS
    'Versioned junction table linking creative assets to media files with contiguous version_number, optional parent_media_id edit lineage, narrowed asset roles, and single-primary enforcement.';
COMMENT ON COLUMN public.asset_media.version_number IS
    'Monotonically increasing 1-based version index within an asset container.';
COMMENT ON COLUMN public.asset_media.parent_media_id IS
    'Optional edit-lineage pointer to the parent media version from which this version was derived.';

-- =============================================================================
-- 4. Rename public.trash.workflow_id -> public.trash.asset_id
-- =============================================================================

ALTER TABLE public.trash RENAME COLUMN workflow_id TO asset_id;
ALTER TABLE public.trash RENAME CONSTRAINT trash_workflow_id_fkey TO trash_asset_id_fkey;
ALTER TABLE public.trash RENAME CONSTRAINT trash_workflow_id_key TO trash_asset_id_key;

ALTER TABLE public.trash ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.trash FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.trash TO service_role;

-- =============================================================================
-- 5. Version-Aware Asset RPCs & Updated 3-Table Unlink RPCs
--    (All Rule R6 compliant: SET search_path = public, pg_temp & service_role-only)
-- =============================================================================

-- 5a. create_asset_placeholder_atomic
CREATE OR REPLACE FUNCTION public.create_asset_placeholder_atomic(
    p_project_id        uuid,
    p_user_id           uuid,
    p_display_name      text        DEFAULT 'Untitled Asset',
    p_source_type       text        DEFAULT 'generation',
    p_folder_id         uuid        DEFAULT NULL,
    p_step_id           text        DEFAULT 'GEN',
    p_width             integer     DEFAULT 1024,
    p_height            integer     DEFAULT 1024,
    p_role              text        DEFAULT 'output',
    p_generation_config jsonb       DEFAULT NULL,
    p_asset_id          uuid        DEFAULT NULL,
    p_media_id          uuid        DEFAULT NULL,
    p_media_type        text        DEFAULT NULL,
    p_metadata          jsonb       DEFAULT NULL,
    p_source_asset_id   uuid        DEFAULT NULL,
    p_asset_metadata    jsonb       DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_asset_id       uuid;
    v_media_id       uuid;
    v_display_name   text;
    v_source_type    text;
    v_width          integer;
    v_height         integer;
    v_role           text;
    v_step_id        text;
    v_media_type     text;
    v_media_metadata jsonb;
    v_asset_metadata jsonb;
BEGIN
    IF p_project_id IS NULL THEN
        RAISE EXCEPTION 'p_project_id is required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    IF p_user_id IS NULL THEN
        RAISE EXCEPTION 'p_user_id is required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Enforce project ownership inside the same atomic transaction
    IF NOT EXISTS (
        SELECT 1
        FROM public.project
        WHERE id = p_project_id
          AND user_id = p_user_id
    ) THEN
        RAISE EXCEPTION 'Project % not found or access denied', p_project_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 2. Enforce tenant ownership on optional source_asset_id lineage pointer
    IF p_source_asset_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1
            FROM public.assets a
            JOIN public.project pr
              ON pr.id = a.project_id
            WHERE a.id = p_source_asset_id
              AND pr.user_id = p_user_id
        ) THEN
            RAISE EXCEPTION 'Source asset % not found or access denied', p_source_asset_id
                USING ERRCODE = 'P0002'; -- no_data_found
        END IF;
    END IF;

    v_asset_id       := COALESCE(p_asset_id, gen_random_uuid());
    v_media_id       := COALESCE(p_media_id, gen_random_uuid());
    v_display_name   := COALESCE(NULLIF(p_display_name, ''), 'Untitled Asset');
    v_source_type    := LOWER(COALESCE(NULLIF(trim(p_source_type), ''), 'generation'));
    v_step_id        := COALESCE(NULLIF(p_step_id, ''), 'GEN');
    v_width          := CASE WHEN p_width IS NOT NULL AND p_width > 0 THEN p_width ELSE 1024 END;
    v_height         := CASE WHEN p_height IS NOT NULL AND p_height > 0 THEN p_height ELSE 1024 END;
    v_role           := LOWER(COALESCE(NULLIF(trim(p_role), ''), 'output'));
    v_asset_metadata := COALESCE(p_asset_metadata, '{}'::jsonb);

    v_media_type := COALESCE(
        NULLIF(p_media_type, ''),
        CASE
            WHEN v_step_id ILIKE '%audio%' THEN 'audio'
            WHEN v_step_id ILIKE '%video%' THEN 'video'
            ELSE 'image'
        END
    );

    v_media_metadata := CASE
        WHEN p_metadata IS NOT NULL AND jsonb_typeof(p_metadata) = 'object' THEN p_metadata
        ELSE '{}'::jsonb
    END;

    IF v_media_type <> 'audio' THEN
        v_media_metadata := jsonb_build_object('width', v_width, 'height', v_height) || v_media_metadata;
    END IF;

    -- 3. Insert asset container row
    INSERT INTO public.assets (
        id,
        project_id,
        display_name,
        source_type,
        folder_id,
        user_id,
        source_asset_id,
        metadata
    )
    VALUES (
        v_asset_id,
        p_project_id,
        v_display_name,
        v_source_type,
        p_folder_id,
        p_user_id,
        p_source_asset_id,
        v_asset_metadata
    )
    RETURNING id INTO v_asset_id;

    -- 4. Insert processing placeholder media row with pre-persisted generation_config and JSONB metadata
    INSERT INTO public.media (
        id,
        project_id,
        step_id,
        url,
        media_type,
        metadata,
        status,
        generation_config
    )
    VALUES (
        v_media_id,
        p_project_id,
        v_step_id,
        NULL,
        v_media_type,
        v_media_metadata,
        'processing',
        p_generation_config
    )
    RETURNING id INTO v_media_id;

    -- 5. Link placeholder media as version 1 primary in public.asset_media
    INSERT INTO public.asset_media (
        asset_id,
        media_id,
        version_number,
        parent_media_id,
        role,
        is_primary,
        metadata
    )
    VALUES (
        v_asset_id,
        v_media_id,
        1,
        NULL,
        v_role,
        true,
        '{}'::jsonb
    );

    RETURN jsonb_build_object(
        'asset_id',        v_asset_id,
        'workflow_id',     v_asset_id,
        'media_id',        v_media_id,
        'version_number',  1,
        'role',            v_role,
        'source_type',     v_source_type,
        'source_asset_id', p_source_asset_id,
        'media_type',      v_media_type
    );
END;
$$;

COMMENT ON FUNCTION public.create_asset_placeholder_atomic(
    uuid, uuid, text, text, uuid, text, integer, integer, text, jsonb, uuid, uuid, text, jsonb, uuid, jsonb
) IS 'Atomically verifies project/source-asset ownership, inserts an asset container + processing placeholder media (with media_type, metadata jsonb, generation_config) + asset_media v1 primary link in a single DB round-trip.';

REVOKE ALL ON FUNCTION public.create_asset_placeholder_atomic(
    uuid, uuid, text, text, uuid, text, integer, integer, text, jsonb, uuid, uuid, text, jsonb, uuid, jsonb
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_asset_placeholder_atomic(
    uuid, uuid, text, text, uuid, text, integer, integer, text, jsonb, uuid, uuid, text, jsonb, uuid, jsonb
) TO service_role;

-- 5b. attach_asset_media
CREATE OR REPLACE FUNCTION public.attach_asset_media(
    p_asset_id        uuid,
    p_media_id        uuid,
    p_role            text    DEFAULT 'output',
    p_parent_media_id uuid    DEFAULT NULL,
    p_set_primary     boolean DEFAULT true,
    p_metadata        jsonb   DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing        RECORD;
    v_is_existing     BOOLEAN := false;
    v_row_id          uuid;
    v_version_number  integer;
    v_parent_media_id uuid;
    v_role            text;
    v_is_primary      BOOLEAN := false;
    v_set_primary     BOOLEAN;
    v_metadata        jsonb;
BEGIN
    IF p_asset_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_asset_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent asset FIRST (consistent parent -> media lock ordering)
    PERFORM 1
    FROM public.assets
    WHERE id = p_asset_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Asset % not found', p_asset_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 2. Lock media FOR KEY SHARE to serialize against concurrent 3-table unlink/reap
    PERFORM 1
    FROM public.media
    WHERE id = p_media_id
    FOR KEY SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Media % not found', p_media_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 3. Idempotent check on existing (asset_id, media_id)
    SELECT id, version_number, parent_media_id, role, is_primary
    INTO v_existing
    FROM public.asset_media
    WHERE asset_id = p_asset_id
      AND media_id = p_media_id;

    IF FOUND THEN
        RETURN jsonb_build_object(
            'id',              v_existing.id,
            'asset_id',        p_asset_id,
            'media_id',        p_media_id,
            'version_number',  v_existing.version_number,
            'parent_media_id', v_existing.parent_media_id,
            'role',            v_existing.role,
            'is_primary',      v_existing.is_primary,
            'is_existing',     true
        );
    END IF;

    -- 4. Validate optional parent_media_id lineage pointer
    IF p_parent_media_id IS NOT NULL THEN
        IF p_parent_media_id = p_media_id THEN
            RAISE EXCEPTION 'parent_media_id cannot reference media_id itself (%)' , p_media_id
                USING ERRCODE = '23514'; -- check_violation
        END IF;

        PERFORM 1
        FROM public.media
        WHERE id = p_parent_media_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Parent media % not found', p_parent_media_id
                USING ERRCODE = 'P0002'; -- no_data_found
        END IF;
    END IF;

    -- 5. Atomically compute next contiguous version_number under asset FOR UPDATE lock
    SELECT COALESCE(MAX(version_number), 0) + 1
    INTO v_version_number
    FROM public.asset_media
    WHERE asset_id = p_asset_id;

    v_set_primary := COALESCE(p_set_primary, true);
    v_role        := LOWER(COALESCE(NULLIF(trim(p_role), ''), 'output'));
    v_metadata    := COALESCE(p_metadata, '{}'::jsonb);

    -- 6. Optionally swap primary pin BEFORE insert to preserve idx_asset_media_single_primary
    IF v_set_primary THEN
        UPDATE public.asset_media
        SET is_primary = false
        WHERE asset_id = p_asset_id
          AND is_primary = true;

        v_is_primary := true;
    ELSE
        v_is_primary := false;
    END IF;

    INSERT INTO public.asset_media (
        asset_id,
        media_id,
        version_number,
        parent_media_id,
        role,
        is_primary,
        metadata,
        created_at
    )
    VALUES (
        p_asset_id,
        p_media_id,
        v_version_number,
        p_parent_media_id,
        v_role,
        v_is_primary,
        v_metadata,
        now()
    )
    RETURNING id, version_number, parent_media_id, role, is_primary
    INTO v_row_id, v_version_number, v_parent_media_id, v_role, v_is_primary;

    RETURN jsonb_build_object(
        'id',              v_row_id,
        'asset_id',        p_asset_id,
        'media_id',        p_media_id,
        'version_number',  v_version_number,
        'parent_media_id', v_parent_media_id,
        'role',            v_role,
        'is_primary',      v_is_primary,
        'is_existing',     v_is_existing
    );
END;
$$;

COMMENT ON FUNCTION public.attach_asset_media(uuid, uuid, text, uuid, boolean, jsonb) IS
    'Atomically attaches a media version to an asset under assets FOR UPDATE + media FOR KEY SHARE locks, idempotently assigning MAX(version_number) + 1, optional parent_media_id lineage, and optional primary swap.';

REVOKE ALL ON FUNCTION public.attach_asset_media(uuid, uuid, text, uuid, boolean, jsonb)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_asset_media(uuid, uuid, text, uuid, boolean, jsonb)
    TO service_role;

-- 5c. set_asset_primary_media
CREATE OR REPLACE FUNCTION public.set_asset_primary_media(
    p_asset_id uuid,
    p_media_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_version_number integer;
BEGIN
    IF p_asset_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_asset_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent asset to serialize concurrent primary switches
    PERFORM 1
    FROM public.assets
    WHERE id = p_asset_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Asset % not found', p_asset_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 2. Verify media is linked to this asset
    SELECT version_number
    INTO v_version_number
    FROM public.asset_media
    WHERE asset_id = p_asset_id
      AND media_id = p_media_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Media % is not associated with asset %', p_media_id, p_asset_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 3. Clear existing primary pin before setting new one (preserves idx_asset_media_single_primary)
    UPDATE public.asset_media
    SET is_primary = false
    WHERE asset_id = p_asset_id
      AND is_primary = true
      AND media_id <> p_media_id;

    -- 4. Set new primary pin
    UPDATE public.asset_media
    SET is_primary = true
    WHERE asset_id = p_asset_id
      AND media_id = p_media_id;

    RETURN jsonb_build_object(
        'asset_id',       p_asset_id,
        'media_id',       p_media_id,
        'version_number', v_version_number,
        'is_primary',     true
    );
END;
$$;

COMMENT ON FUNCTION public.set_asset_primary_media(uuid, uuid) IS
    'Atomically switches the active primary media version for an asset under assets FOR UPDATE lock, preserving idx_asset_media_single_primary.';

REVOKE ALL ON FUNCTION public.set_asset_primary_media(uuid, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_asset_primary_media(uuid, uuid)
    TO service_role;

-- 5d. set_asset_primary_media_if_none
CREATE OR REPLACE FUNCTION public.set_asset_primary_media_if_none(
    p_asset_id uuid,
    p_media_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_version_number integer;
    v_has_primary    BOOLEAN;
BEGIN
    IF p_asset_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_asset_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent asset
    PERFORM 1
    FROM public.assets
    WHERE id = p_asset_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Asset % not found', p_asset_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 2. Verify media is linked to this asset
    SELECT version_number
    INTO v_version_number
    FROM public.asset_media
    WHERE asset_id = p_asset_id
      AND media_id = p_media_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Media % is not associated with asset %', p_media_id, p_asset_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 3. Preserve existing primary if already established
    SELECT EXISTS (
        SELECT 1
        FROM public.asset_media
        WHERE asset_id = p_asset_id
          AND is_primary = true
    ) INTO v_has_primary;

    IF v_has_primary THEN
        RETURN jsonb_build_object(
            'asset_id',       p_asset_id,
            'media_id',       p_media_id,
            'version_number', v_version_number,
            'is_primary',     false,
            'established',    false
        );
    END IF;

    -- 4. Claim primary atomically
    UPDATE public.asset_media
    SET is_primary = true
    WHERE asset_id = p_asset_id
      AND media_id = p_media_id;

    RETURN jsonb_build_object(
        'asset_id',       p_asset_id,
        'media_id',       p_media_id,
        'version_number', v_version_number,
        'is_primary',     true,
        'established',    true
    );
END;
$$;

COMMENT ON FUNCTION public.set_asset_primary_media_if_none(uuid, uuid) IS
    'Atomically claims the primary version slot for an asset iff no primary media currently exists.';

REVOKE ALL ON FUNCTION public.set_asset_primary_media_if_none(uuid, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_asset_primary_media_if_none(uuid, uuid)
    TO service_role;

-- 5e. unlink_asset_media_and_reap_orphan (3-Table Cross-Junction Safe)
CREATE OR REPLACE FUNCTION public.unlink_asset_media_and_reap_orphan(
    p_asset_id uuid,
    p_media_id uuid,
    p_role     text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_media_rec              RECORD;
    v_was_primary            BOOLEAN := false;
    v_remaining_links        INT := 0;
    v_deleted_relation_count INT := 0;
BEGIN
    IF p_asset_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_asset_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent asset FIRST if present (consistent parent -> media lock ordering)
    PERFORM 1
    FROM public.assets
    WHERE id = p_asset_id
    FOR UPDATE;

    -- 2. Lock public.media FOR UPDATE to coordinate with concurrent attach/unlink across all 3 tables
    SELECT id, url
    INTO v_media_rec
    FROM public.media
    WHERE id = p_media_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'unlinked',        false,
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', 0,
            'reason',          'media_not_found'
        );
    END IF;

    -- 3. Check if any relation being removed was primary for this asset
    SELECT COALESCE(bool_or(is_primary), false)
    INTO v_was_primary
    FROM public.asset_media
    WHERE asset_id = p_asset_id
      AND media_id = p_media_id
      AND (p_role IS NULL OR role = p_role);

    -- 4. Delete matching asset_media relation(s)
    DELETE FROM public.asset_media
    WHERE asset_id = p_asset_id
      AND media_id = p_media_id
      AND (p_role IS NULL OR role = p_role);

    GET DIAGNOSTICS v_deleted_relation_count = ROW_COUNT;

    -- 5. Count remaining links across ALL 3 junction tables (asset_media + character_media + element_media)
    SELECT
        (SELECT count(*) FROM public.asset_media     WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.character_media WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.element_media   WHERE media_id = p_media_id)
    INTO v_remaining_links;

    IF v_deleted_relation_count = 0 THEN
        RETURN jsonb_build_object(
            'unlinked',        false,
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', v_remaining_links,
            'reason',          'relation_not_found'
        );
    END IF;

    -- 6. Clear primary pin with zero auto-promotion when removed relation was primary
    IF v_was_primary THEN
        UPDATE public.asset_media
        SET is_primary = false
        WHERE asset_id = p_asset_id
          AND is_primary = true;
    END IF;

    -- 7. Reap public.media ONLY when zero references remain across all 3 junction tables
    IF v_remaining_links = 0 THEN
        DELETE FROM public.media
        WHERE id = p_media_id;

        RETURN jsonb_build_object(
            'unlinked',        true,
            'is_orphan',       true,
            'storage_url',     v_media_rec.url,
            'remaining_links', 0,
            'was_primary',     v_was_primary
        );
    ELSE
        RETURN jsonb_build_object(
            'unlinked',        true,
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', v_remaining_links,
            'was_primary',     v_was_primary
        );
    END IF;
END;
$$;

COMMENT ON FUNCTION public.unlink_asset_media_and_reap_orphan(uuid, uuid, text) IS
    'Atomically unlinks an asset_media relation under asset + media FOR UPDATE locks and reaps public.media iff zero links remain across asset_media, character_media, and element_media.';

REVOKE ALL ON FUNCTION public.unlink_asset_media_and_reap_orphan(uuid, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_asset_media_and_reap_orphan(uuid, uuid, text)
    TO service_role;

-- 5f. Update unlink_character_media_and_reap_orphan to query public.asset_media
CREATE OR REPLACE FUNCTION public.unlink_character_media_and_reap_orphan(
    p_character_id uuid,
    p_media_id     uuid,
    p_role         text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_media_rec              RECORD;
    v_was_primary            BOOLEAN := false;
    v_remaining_links        INT := 0;
    v_deleted_relation_count INT := 0;
BEGIN
    IF p_character_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_character_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent character FIRST if present (consistent parent -> media lock ordering)
    PERFORM 1
    FROM public.characters
    WHERE id = p_character_id
    FOR UPDATE;

    -- 2. Lock public.media FOR UPDATE to coordinate with concurrent attach/unlink across all 3 tables
    SELECT id, url
    INTO v_media_rec
    FROM public.media
    WHERE id = p_media_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'unlinked',        false,
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', 0,
            'reason',          'media_not_found'
        );
    END IF;

    -- 3. Check if any relation being removed was primary for this character
    SELECT COALESCE(bool_or(is_primary), false)
    INTO v_was_primary
    FROM public.character_media
    WHERE character_id = p_character_id
      AND media_id = p_media_id
      AND (p_role IS NULL OR role = p_role);

    -- 4. Delete matching character_media relation(s)
    DELETE FROM public.character_media
    WHERE character_id = p_character_id
      AND media_id = p_media_id
      AND (p_role IS NULL OR role = p_role);

    GET DIAGNOSTICS v_deleted_relation_count = ROW_COUNT;

    -- 5. Count remaining links across ALL 3 junction tables (asset_media + character_media + element_media)
    SELECT
        (SELECT count(*) FROM public.asset_media     WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.character_media WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.element_media   WHERE media_id = p_media_id)
    INTO v_remaining_links;

    IF v_deleted_relation_count = 0 THEN
        RETURN jsonb_build_object(
            'unlinked',        false,
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', v_remaining_links,
            'reason',          'relation_not_found'
        );
    END IF;

    -- 6. Clear primary cover pointer with zero auto-promotion when removed relation was primary
    IF v_was_primary THEN
        UPDATE public.character_media
        SET is_primary = false
        WHERE character_id = p_character_id
          AND is_primary = true;
    END IF;

    UPDATE public.characters
    SET primary_media_id = NULL
    WHERE id = p_character_id
      AND primary_media_id = p_media_id;

    -- 7. Reap public.media ONLY when zero references remain across all 3 junction tables
    IF v_remaining_links = 0 THEN
        DELETE FROM public.media
        WHERE id = p_media_id;

        RETURN jsonb_build_object(
            'unlinked',        true,
            'is_orphan',       true,
            'storage_url',     v_media_rec.url,
            'remaining_links', 0,
            'was_primary',     v_was_primary
        );
    ELSE
        RETURN jsonb_build_object(
            'unlinked',        true,
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', v_remaining_links,
            'was_primary',     v_was_primary
        );
    END IF;
END;
$$;

COMMENT ON FUNCTION public.unlink_character_media_and_reap_orphan(uuid, uuid, text) IS
    'Atomically unlinks a character_media relation under character + media FOR UPDATE locks, clears characters.primary_media_id if matched, and reaps public.media iff zero links remain across asset_media, character_media, and element_media.';

REVOKE ALL ON FUNCTION public.unlink_character_media_and_reap_orphan(uuid, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_character_media_and_reap_orphan(uuid, uuid, text)
    TO service_role;

-- 5g. Update unlink_element_media_and_reap_orphan to query public.asset_media
CREATE OR REPLACE FUNCTION public.unlink_element_media_and_reap_orphan(
    p_element_id uuid,
    p_media_id   uuid,
    p_role       text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_media_rec              RECORD;
    v_was_primary            BOOLEAN := false;
    v_remaining_links        INT := 0;
    v_deleted_relation_count INT := 0;
BEGIN
    IF p_element_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_element_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent element FIRST if present (consistent parent -> media lock ordering)
    PERFORM 1
    FROM public.element
    WHERE id = p_element_id
    FOR UPDATE;

    -- 2. Lock public.media FOR UPDATE to coordinate with concurrent attach/unlink across all 3 tables
    SELECT id, url
    INTO v_media_rec
    FROM public.media
    WHERE id = p_media_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'unlinked',        false,
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', 0,
            'reason',          'media_not_found'
        );
    END IF;

    -- 3. Check if any relation being removed was primary for this element
    SELECT COALESCE(bool_or(is_primary), false)
    INTO v_was_primary
    FROM public.element_media
    WHERE element_id = p_element_id
      AND media_id = p_media_id
      AND (p_role IS NULL OR role = p_role);

    -- 4. Delete matching element_media relation(s)
    DELETE FROM public.element_media
    WHERE element_id = p_element_id
      AND media_id = p_media_id
      AND (p_role IS NULL OR role = p_role);

    GET DIAGNOSTICS v_deleted_relation_count = ROW_COUNT;

    -- 5. Count remaining links across ALL 3 junction tables (asset_media + character_media + element_media)
    SELECT
        (SELECT count(*) FROM public.asset_media     WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.character_media WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.element_media   WHERE media_id = p_media_id)
    INTO v_remaining_links;

    IF v_deleted_relation_count = 0 THEN
        RETURN jsonb_build_object(
            'unlinked',        false,
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', v_remaining_links,
            'reason',          'relation_not_found'
        );
    END IF;

    -- 6. Clear primary cover pointer with zero auto-promotion when removed relation was primary
    IF v_was_primary THEN
        UPDATE public.element_media
        SET is_primary = false
        WHERE element_id = p_element_id
          AND is_primary = true;
    END IF;

    UPDATE public.element
    SET primary_media_id = NULL
    WHERE id = p_element_id
      AND primary_media_id = p_media_id;

    -- 7. Reap public.media ONLY when zero references remain across all 3 junction tables
    IF v_remaining_links = 0 THEN
        DELETE FROM public.media
        WHERE id = p_media_id;

        RETURN jsonb_build_object(
            'unlinked',        true,
            'is_orphan',       true,
            'storage_url',     v_media_rec.url,
            'remaining_links', 0,
            'was_primary',     v_was_primary
        );
    ELSE
        RETURN jsonb_build_object(
            'unlinked',        true,
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', v_remaining_links,
            'was_primary',     v_was_primary
        );
    END IF;
END;
$$;

COMMENT ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid, text) IS
    'Atomically unlinks an element_media relation under element + media FOR UPDATE locks, clears element.primary_media_id if matched, and reaps public.media iff zero links remain across asset_media, character_media, and element_media.';

REVOKE ALL ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid, text)
    TO service_role;

-- =============================================================================
-- 6. Refresh PostgREST Schema Cache
-- =============================================================================
NOTIFY pgrst, 'reload schema';

COMMIT;
