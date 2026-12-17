-- =============================================================================
-- Migration: Phase 1 Headless /v1/* Platform Schema Foundation
-- Ticket: #34 (T1)
--
--   1. public.project.is_default + partial unique index + atomic
--      public.ensure_default_project(uuid) RPC (Rule R6 hardened).
--   2. public.media.user_id + backfill from public.project + NOT NULL +
--      media_user_id_fkey (ON DELETE CASCADE) + sync
--      public.create_asset_placeholder_atomic(...) to persist user_id.
--   3. Harden public.characters.project_id (backfill any NULL via
--      ensure_default_project, then SET NOT NULL).
--   4. Add 10 composite keyset cursor & FK indexes for /v1/* list endpoints.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. public.project.is_default + atomic public.ensure_default_project(uuid)
-- -----------------------------------------------------------------------------

ALTER TABLE public.project
    ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_single_default_per_user
    ON public.project (user_id)
    WHERE (is_default = true);

CREATE OR REPLACE FUNCTION public.ensure_default_project(p_user_id uuid)
RETURNS public.project
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_project public.project;
BEGIN
    IF p_user_id IS NULL THEN
        RAISE EXCEPTION 'p_user_id is required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    INSERT INTO public.project (user_id, project_name, is_default)
    VALUES (p_user_id, 'Default', true)
    ON CONFLICT (user_id) WHERE (is_default = true) DO NOTHING;

    SELECT *
    INTO v_project
    FROM public.project
    WHERE user_id = p_user_id
      AND is_default = true;

    RETURN v_project;
END;
$function$;

REVOKE ALL ON FUNCTION public.ensure_default_project(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_default_project(uuid) TO service_role;

-- -----------------------------------------------------------------------------
-- 2. public.media.user_id + backfill + FK + create_asset_placeholder_atomic
-- -----------------------------------------------------------------------------

ALTER TABLE public.media
    ADD COLUMN IF NOT EXISTS user_id uuid;

UPDATE public.media m
SET user_id = p.user_id
FROM public.project p
WHERE m.project_id = p.id
  AND m.user_id IS NULL;

ALTER TABLE public.media
    ALTER COLUMN user_id SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.media'::regclass
          AND conname = 'media_user_id_fkey'
    ) THEN
        ALTER TABLE public.media
            ADD CONSTRAINT media_user_id_fkey
            FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.create_asset_placeholder_atomic(p_project_id uuid, p_user_id uuid, p_display_name text DEFAULT 'Untitled Asset'::text, p_source_type text DEFAULT 'generation'::text, p_folder_id uuid DEFAULT NULL::uuid, p_step_id text DEFAULT 'GEN'::text, p_width integer DEFAULT 1024, p_height integer DEFAULT 1024, p_role text DEFAULT 'output'::text, p_generation_config jsonb DEFAULT NULL::jsonb, p_asset_id uuid DEFAULT NULL::uuid, p_media_id uuid DEFAULT NULL::uuid, p_media_type text DEFAULT NULL::text, p_metadata jsonb DEFAULT NULL::jsonb, p_source_asset_id uuid DEFAULT NULL::uuid, p_asset_metadata jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
        user_id,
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
        p_user_id,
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
$function$;

REVOKE ALL ON FUNCTION public.create_asset_placeholder_atomic(p_project_id uuid, p_user_id uuid, p_display_name text, p_source_type text, p_folder_id uuid, p_step_id text, p_width integer, p_height integer, p_role text, p_generation_config jsonb, p_asset_id uuid, p_media_id uuid, p_media_type text, p_metadata jsonb, p_source_asset_id uuid, p_asset_metadata jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_asset_placeholder_atomic(p_project_id uuid, p_user_id uuid, p_display_name text, p_source_type text, p_folder_id uuid, p_step_id text, p_width integer, p_height integer, p_role text, p_generation_config jsonb, p_asset_id uuid, p_media_id uuid, p_media_type text, p_metadata jsonb, p_source_asset_id uuid, p_asset_metadata jsonb) TO service_role;

-- -----------------------------------------------------------------------------
-- 3. Harden public.characters.project_id (backfill NULL -> NOT NULL)
-- -----------------------------------------------------------------------------

UPDATE public.characters c
SET project_id = (public.ensure_default_project(c.user_id)).id
WHERE c.project_id IS NULL;

ALTER TABLE public.characters
    ALTER COLUMN project_id SET NOT NULL;

-- -----------------------------------------------------------------------------
-- 4. Composite Keyset Cursor & FK Indexes
-- -----------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_project_user_cursor
    ON public.project (user_id, create_time DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_media_user_cursor
    ON public.media (user_id, create_time DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_media_project_cursor
    ON public.media (project_id, create_time DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_assets_user_active_cursor
    ON public.assets (user_id, create_time DESC, id DESC)
    WHERE (deleted_at IS NULL);

CREATE INDEX IF NOT EXISTS idx_assets_project_active_cursor
    ON public.assets (project_id, create_time DESC, id DESC)
    WHERE (deleted_at IS NULL);

CREATE INDEX IF NOT EXISTS idx_assets_user_trashed_cursor
    ON public.assets (user_id, deleted_at DESC, id DESC)
    WHERE (deleted_at IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_characters_user_cursor
    ON public.characters (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_characters_project_cursor
    ON public.characters (project_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_elements_user_cursor
    ON public.elements (user_id, create_time DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_elements_project_cursor
    ON public.elements (project_id, create_time DESC, id DESC);

NOTIFY pgrst, 'reload schema';

COMMIT;
