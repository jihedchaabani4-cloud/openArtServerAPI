-- Migration: 20261202143000_media_audio_and_metadata.sql
-- Description:
--   Move modality-specific technical attributes (width, height, duration_ms, fps, has_audio,
--   codec, sample_rate, channels, thumbnail_url, etc.) into a unified `metadata jsonb` column on
--   public.media alongside universal columns (`media_type`, `mime_type`, `file_size`).
--   Backfills existing rows into `metadata` and `media_type`, drops `width` and `height` columns,
--   updates placeholder creation RPCs (`create_generation_placeholder_atomic`,
--   `create_workflow_with_placeholder_media`) to write `media_type` + `metadata`, and indexes
--   `(project_id, media_type)`.

BEGIN;

-- 1. Add universal classification, storage-size, and flexible JSONB metadata columns idempotently
ALTER TABLE public.media
  ADD COLUMN IF NOT EXISTS media_type text NOT NULL DEFAULT 'image',
  ADD COLUMN IF NOT EXISTS mime_type text,
  ADD COLUMN IF NOT EXISTS file_size bigint,
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 2. Backfill media_type for existing video rows (from URL extension or video step_id)
UPDATE public.media
SET media_type = 'video'
WHERE media_type = 'image'
  AND (
    (url IS NOT NULL AND url ~* '\.(mp4|webm|mov|m4v)(\?.*)?$')
    OR step_id ILIKE '%video%'
  );

-- 3. Backfill legacy width/height columns into metadata jsonb before dropping them
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'media'
      AND column_name = 'width'
  ) THEN
    UPDATE public.media
    SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_strip_nulls(
      jsonb_build_object('width', width, 'height', height)
    )
    WHERE width IS NOT NULL OR height IS NOT NULL;
  END IF;
END $$;

-- 4. Drop legacy modality-specific width/height columns and constraints
ALTER TABLE public.media
  DROP CONSTRAINT IF EXISTS media_width_check,
  DROP CONSTRAINT IF EXISTS media_height_check,
  DROP CONSTRAINT IF EXISTS media_dimensions_check,
  DROP COLUMN IF EXISTS width,
  DROP COLUMN IF EXISTS height,
  DROP COLUMN IF EXISTS duration_ms,
  DROP COLUMN IF EXISTS fps,
  DROP COLUMN IF EXISTS has_audio,
  DROP COLUMN IF EXISTS codec,
  DROP COLUMN IF EXISTS thumbnail_url;

-- 5. Add named CHECK constraints idempotently
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'media_media_type_check'
      AND conrelid = 'public.media'::regclass
  ) THEN
    ALTER TABLE public.media
      ADD CONSTRAINT media_media_type_check
      CHECK (media_type IN ('image', 'video', 'audio'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'media_file_size_check'
      AND conrelid = 'public.media'::regclass
  ) THEN
    ALTER TABLE public.media
      ADD CONSTRAINT media_file_size_check
      CHECK (file_size IS NULL OR file_size >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'media_metadata_object_check'
      AND conrelid = 'public.media'::regclass
  ) THEN
    ALTER TABLE public.media
      ADD CONSTRAINT media_metadata_object_check
      CHECK (jsonb_typeof(metadata) = 'object');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'media_metadata_dimensions_check'
      AND conrelid = 'public.media'::regclass
  ) THEN
    ALTER TABLE public.media
      ADD CONSTRAINT media_metadata_dimensions_check
      CHECK (
        (
          NOT (metadata ? 'width')
          OR NULLIF(metadata->>'width', '') IS NULL
          OR (metadata->>'width')::numeric > 0
        )
        AND (
          NOT (metadata ? 'height')
          OR NULLIF(metadata->>'height', '') IS NULL
          OR (metadata->>'height')::numeric > 0
        )
      );
  END IF;
END $$;

-- 6. Composite index for project-scoped media filtering by media_type
CREATE INDEX IF NOT EXISTS idx_media_project_media_type
  ON public.media (project_id, media_type);

-- 7. Update create_generation_placeholder_atomic RPC to write media_type + metadata jsonb
DROP FUNCTION IF EXISTS public.create_generation_placeholder_atomic(
  uuid, uuid, text, text, uuid, text, integer, integer, text, jsonb, uuid, uuid
);

CREATE OR REPLACE FUNCTION public.create_generation_placeholder_atomic(
    p_project_id        uuid,
    p_user_id           uuid,
    p_display_name      text        DEFAULT 'Untitled Workflow',
    p_workflow_type     text        DEFAULT 'GENERATION',
    p_folder_id         uuid        DEFAULT NULL,
    p_step_id           text        DEFAULT 'GEN',
    p_width             integer     DEFAULT 1024,
    p_height            integer     DEFAULT 1024,
    p_role              text        DEFAULT 'output',
    p_generation_config jsonb       DEFAULT NULL,
    p_workflow_id       uuid        DEFAULT NULL,
    p_media_id          uuid        DEFAULT NULL,
    p_media_type        text        DEFAULT NULL,
    p_metadata          jsonb       DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_workflow_id  uuid;
    v_media_id     uuid;
    v_display_name text;
    v_width        integer;
    v_height       integer;
    v_role         text;
    v_step_id      text;
    v_media_type   text;
    v_metadata     jsonb;
BEGIN
    IF p_project_id IS NULL THEN
        RAISE EXCEPTION 'p_project_id is required';
    END IF;

    IF p_user_id IS NULL THEN
        RAISE EXCEPTION 'p_user_id is required';
    END IF;

    -- 1. Enforce project ownership inside the same atomic transaction
    IF NOT EXISTS (
        SELECT 1
        FROM public.project
        WHERE id = p_project_id
          AND user_id = p_user_id
    ) THEN
        RAISE EXCEPTION 'Project % not found or access denied', p_project_id;
    END IF;

    v_workflow_id  := COALESCE(p_workflow_id, gen_random_uuid());
    v_media_id     := COALESCE(p_media_id, gen_random_uuid());
    v_display_name := COALESCE(NULLIF(p_display_name, ''), 'Untitled Workflow');
    v_step_id      := COALESCE(NULLIF(p_step_id, ''), 'GEN');
    v_width        := CASE WHEN p_width IS NOT NULL AND p_width > 0 THEN p_width ELSE 1024 END;
    v_height       := CASE WHEN p_height IS NOT NULL AND p_height > 0 THEN p_height ELSE 1024 END;
    v_role         := COALESCE(NULLIF(p_role, ''), 'output');
    v_media_type   := COALESCE(
        NULLIF(p_media_type, ''),
        CASE
            WHEN v_step_id ILIKE '%audio%' THEN 'audio'
            WHEN v_step_id ILIKE '%video%' THEN 'video'
            ELSE 'image'
        END
    );

    v_metadata := CASE
        WHEN p_metadata IS NOT NULL AND jsonb_typeof(p_metadata) = 'object' THEN p_metadata
        ELSE '{}'::jsonb
    END;

    IF v_media_type <> 'audio' THEN
        v_metadata := jsonb_build_object('width', v_width, 'height', v_height) || v_metadata;
    END IF;

    -- 2. Insert workflow row
    INSERT INTO public.workflow (
        id,
        project_id,
        display_name,
        workflow_type,
        folder_id,
        user_id
    )
    VALUES (
        v_workflow_id,
        p_project_id,
        v_display_name,
        COALESCE(NULLIF(p_workflow_type, ''), 'GENERATION'),
        p_folder_id,
        p_user_id
    )
    RETURNING id INTO v_workflow_id;

    -- 3. Insert placeholder media row with pre-persisted generation_config and JSONB metadata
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
        v_metadata,
        'processing',
        p_generation_config
    )
    RETURNING id INTO v_media_id;

    -- 4. Link placeholder media as primary in public.workflow_media
    INSERT INTO public.workflow_media (
        workflow_id,
        media_id,
        role,
        is_primary
    )
    VALUES (
        v_workflow_id,
        v_media_id,
        v_role,
        true
    )
    ON CONFLICT (workflow_id, media_id, role)
    DO UPDATE SET is_primary = true;

    RETURN jsonb_build_object(
        'workflow_id', v_workflow_id,
        'media_id',    v_media_id,
        'role',        v_role,
        'media_type',  v_media_type
    );
END;
$$;

COMMENT ON FUNCTION public.create_generation_placeholder_atomic(
    uuid, uuid, text, text, uuid, text, integer, integer, text, jsonb, uuid, uuid, text, jsonb
) IS 'Atomically verifies project ownership, inserts workflow + processing placeholder media (with media_type, metadata jsonb, and generation_config) + workflow_media primary link in a single DB round-trip.';

REVOKE ALL ON FUNCTION public.create_generation_placeholder_atomic(
    uuid, uuid, text, text, uuid, text, integer, integer, text, jsonb, uuid, uuid, text, jsonb
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_generation_placeholder_atomic(
    uuid, uuid, text, text, uuid, text, integer, integer, text, jsonb, uuid, uuid, text, jsonb
) TO service_role;

-- 8. Update legacy create_workflow_with_placeholder_media RPC to write media_type + metadata jsonb
CREATE OR REPLACE FUNCTION public.create_workflow_with_placeholder_media(
    p_project_id uuid,
    p_session_id uuid DEFAULT NULL::uuid,
    p_display_name text DEFAULT 'Untitled'::text,
    p_workflow_type text DEFAULT 'GENERATION'::text,
    p_generation_config_id uuid DEFAULT NULL::uuid,
    p_step_id text DEFAULT 'GEN'::text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_workflow_id UUID;
    v_media_id    UUID;
    v_media_type  TEXT;
BEGIN
    v_media_type := CASE
        WHEN p_step_id ILIKE '%audio%' THEN 'audio'
        WHEN p_step_id ILIKE '%video%' THEN 'video'
        ELSE 'image'
    END;

    -- 1. Insert Workflow row (no session_id column)
    INSERT INTO public.workflow (project_id, display_name, workflow_type)
    VALUES (p_project_id, p_display_name, p_workflow_type)
    RETURNING id INTO v_workflow_id;

    -- 2. Insert Media placeholder row using media_type + metadata jsonb
    INSERT INTO public.media (
        project_id,
        step_id,
        status,
        url,
        media_type,
        metadata
    )
    VALUES (
        p_project_id,
        p_step_id,
        'processing',
        NULL,
        v_media_type,
        CASE
            WHEN v_media_type = 'audio' THEN '{}'::jsonb
            ELSE jsonb_build_object('width', 1024, 'height', 1024)
        END
    )
    RETURNING id INTO v_media_id;

    -- 3. Link as primary media in public.workflow_media (canonical relation)
    INSERT INTO public.workflow_media (workflow_id, media_id, role, is_primary)
    VALUES (
        v_workflow_id,
        v_media_id,
        CASE
            WHEN p_step_id = 'character_sheet' THEN 'sheet'
            WHEN p_step_id = 'character_detail' THEN 'detail'
            WHEN p_step_id IN ('element_sheet', 'element_reference') THEN 'detail'
            WHEN p_step_id = 'upload' THEN 'original'
            ELSE 'output'
        END,
        true
    )
    ON CONFLICT (workflow_id, media_id, role)
    DO UPDATE SET is_primary = true;

    RETURN jsonb_build_object(
        'workflow_id', v_workflow_id,
        'media_id',    v_media_id
    );
END;
$$;

-- 9. Column documentation
COMMENT ON COLUMN public.media.media_type IS
  'Canonical media modality: image, video, or audio.';
COMMENT ON COLUMN public.media.mime_type IS
  'Validated MIME type detected during ingestion or upload.';
COMMENT ON COLUMN public.media.file_size IS
  'Persisted file size in bytes.';
COMMENT ON COLUMN public.media.metadata IS
  'Modality-specific technical metadata JSONB object (e.g. width/height for image/video; duration_ms, fps, has_audio, codec, sample_rate, channels, thumbnail_url).';

COMMIT;
