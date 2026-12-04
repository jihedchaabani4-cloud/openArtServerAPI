-- Migration: 20261204161500_decouple_entities_and_3table_reap.sql
-- Ticket:    #7 (T1: DB Expand — Entity Decoupling Schema, Hygiene & 3-Table Safe Reap RPCs)
-- Spec:      #6 (Decouple Characters & Elements and Upgrade Workflow Container to Versioned Assets)
--
-- Description:
--   Phase 0 + Phase 1A additive expand migration preparing live Supabase for standalone
--   Characters and Elements without breaking existing workflow containers:
--     1. Pre-flight hygiene:
--        - Drop unused legacy public.workflow_type Postgres enum (0 column references).
--        - Drop dead legacy characters.{avatar_url, turnaround_url, reference_images} columns
--          (reconciling drift from 20261019040000).
--        - Add characters.primary_media_id FK column + partial index for cover pointer sync.
--        - Revoke PUBLIC, anon, authenticated EXECUTE on legacy workflow RPCs
--          (create_workflow_with_placeholder_media, set_workflow_primary_media).
--     2. Standalone public.element ownership:
--        - Add user_id, project_id, is_favorited, primary_media_id.
--        - Backfill live linked element rows from public.workflow.
--        - Delete orphan element test rows where workflow_id IS NULL and ownership is NULL.
--        - Enforce NOT NULL on user_id & project_id, add FKs and indexes, enable RLS,
--          and lock down privileges to service_role.
--     3. Dedicated entity media junction tables:
--        - Create public.character_media and public.element_media with surrogate UUID PK,
--          UNIQUE (entity_id, media_id), media_id ON DELETE CASCADE, role CHECK constraints,
--          metadata jsonb object CHECK, single-primary partial unique indexes, FK/query indexes,
--          RLS enabled, and service_role-only grants.
--        - Backfill all live character & element media links from public.workflow_media,
--          preserving is_primary flags and syncing characters.primary_media_id &
--          element.primary_media_id.
--     4. 3-table cross-junction orphan reaping & entity media RPCs:
--        - Upgrade unlink_workflow_media_and_reap_orphan to lock public.media FOR UPDATE
--          and verify zero remaining links across ALL 3 junction tables
--          (workflow_media + character_media + element_media) before deleting public.media.
--        - Add atomic attach, set-primary, set-primary-if-none, and 3-table unlink-and-reap
--          RPCs for characters and elements, using consistent parent-then-media lock ordering
--          to prevent AB-BA deadlocks, keeping primary_media_id in sync, and enforcing
--          SET search_path = public, pg_temp + service_role-only EXECUTE grants.

BEGIN;

-- =============================================================================
-- 1. Pre-flight DB Hygiene
-- =============================================================================

-- 1a. Drop unused legacy enum public.workflow_type (workflow.workflow_type is text)
DROP TYPE IF EXISTS public.workflow_type;

-- 1b. Drop dead legacy media URL columns on public.characters (reconciles 20261019040000 drift)
ALTER TABLE public.characters
    DROP COLUMN IF EXISTS avatar_url,
    DROP COLUMN IF EXISTS turnaround_url,
    DROP COLUMN IF EXISTS reference_images;

-- 1c. Ensure public.characters has primary_media_id FK column for standalone cover pointer
ALTER TABLE public.characters
    ADD COLUMN IF NOT EXISTS primary_media_id uuid NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'characters_primary_media_id_fkey'
          AND conrelid = 'public.characters'::regclass
    ) THEN
        ALTER TABLE public.characters
            ADD CONSTRAINT characters_primary_media_id_fkey
            FOREIGN KEY (primary_media_id)
            REFERENCES public.media(id)
            ON DELETE SET NULL;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_characters_primary_media_id
    ON public.characters (primary_media_id)
    WHERE primary_media_id IS NOT NULL;

-- 1d. Revoke PUBLIC, anon, authenticated EXECUTE on legacy workflow RPCs
REVOKE ALL ON FUNCTION public.create_workflow_with_placeholder_media(uuid, uuid, text, text, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_workflow_with_placeholder_media(uuid, uuid, text, text, uuid, text)
    TO service_role;

REVOKE ALL ON FUNCTION public.set_workflow_primary_media(uuid, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_workflow_primary_media(uuid, uuid)
    TO service_role;

-- =============================================================================
-- 2. Standalone public.element Ownership & Cover/Favorite Columns
-- =============================================================================

-- 2a. Add ownership, favorite, and cover columns (nullable first for backfill)
ALTER TABLE public.element
    ADD COLUMN IF NOT EXISTS user_id          uuid,
    ADD COLUMN IF NOT EXISTS project_id       uuid,
    ADD COLUMN IF NOT EXISTS is_favorited     boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS primary_media_id uuid NULL;

-- 2b. Backfill ownership & favorite flag for existing workflow-linked elements
UPDATE public.element e
SET
    user_id      = COALESCE(e.user_id, w.user_id),
    project_id   = COALESCE(e.project_id, w.project_id),
    is_favorited = COALESCE(w.favorited, e.is_favorited, false)
FROM public.workflow w
WHERE e.workflow_id = w.id
  AND (e.user_id IS NULL OR e.project_id IS NULL);

-- 2c. Remove orphan test element rows with no workflow link and no ownership
DELETE FROM public.element
WHERE workflow_id IS NULL
  AND (user_id IS NULL OR project_id IS NULL);

-- 2d. Enforce NOT NULL on standalone ownership columns
ALTER TABLE public.element
    ALTER COLUMN user_id SET NOT NULL,
    ALTER COLUMN project_id SET NOT NULL;

-- 2e. Add foreign key constraints idempotently
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'element_user_id_fkey'
          AND conrelid = 'public.element'::regclass
    ) THEN
        ALTER TABLE public.element
            ADD CONSTRAINT element_user_id_fkey
            FOREIGN KEY (user_id)
            REFERENCES auth.users(id)
            ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'element_project_id_fkey'
          AND conrelid = 'public.element'::regclass
    ) THEN
        ALTER TABLE public.element
            ADD CONSTRAINT element_project_id_fkey
            FOREIGN KEY (project_id)
            REFERENCES public.project(id)
            ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'element_primary_media_id_fkey'
          AND conrelid = 'public.element'::regclass
    ) THEN
        ALTER TABLE public.element
            ADD CONSTRAINT element_primary_media_id_fkey
            FOREIGN KEY (primary_media_id)
            REFERENCES public.media(id)
            ON DELETE SET NULL;
    END IF;
END $$;

-- 2f. Index ownership, project listing, and cover FK columns on public.element
CREATE INDEX IF NOT EXISTS idx_element_user_id
    ON public.element (user_id);

CREATE INDEX IF NOT EXISTS idx_element_project_id
    ON public.element (project_id);

CREATE INDEX IF NOT EXISTS idx_element_project_create_time
    ON public.element (project_id, create_time DESC);

CREATE INDEX IF NOT EXISTS idx_element_primary_media_id
    ON public.element (primary_media_id)
    WHERE primary_media_id IS NOT NULL;

-- 2g. Harden RLS and table grants on public.element (service_role-only, matching characters & trash)
ALTER TABLE public.element ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.element FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.element TO service_role;

-- =============================================================================
-- 3. Dedicated Entity Media Junction Tables (character_media & element_media)
-- =============================================================================

-- 3a. Create public.character_media
CREATE TABLE IF NOT EXISTS public.character_media (
    id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    character_id uuid        NOT NULL REFERENCES public.characters(id) ON DELETE CASCADE,
    media_id     uuid        NOT NULL REFERENCES public.media(id) ON DELETE CASCADE,
    role         text        NOT NULL DEFAULT 'detail',
    is_primary   boolean     NOT NULL DEFAULT false,
    metadata     jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT character_media_character_media_uq UNIQUE (character_id, media_id),
    CONSTRAINT character_media_role_check CHECK (role IN ('sheet', 'detail', 'avatar', 'turnaround', 'reference')),
    CONSTRAINT character_media_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_character_media_character_created
    ON public.character_media (character_id, created_at);

CREATE INDEX IF NOT EXISTS idx_character_media_media_id
    ON public.character_media (media_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_character_media_single_primary
    ON public.character_media (character_id)
    WHERE (is_primary = true);

ALTER TABLE public.character_media ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.character_media FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.character_media TO service_role;

-- 3b. Create public.element_media
CREATE TABLE IF NOT EXISTS public.element_media (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    element_id uuid        NOT NULL REFERENCES public.element(id) ON DELETE CASCADE,
    media_id   uuid        NOT NULL REFERENCES public.media(id) ON DELETE CASCADE,
    role       text        NOT NULL DEFAULT 'detail',
    is_primary boolean     NOT NULL DEFAULT false,
    metadata   jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT element_media_element_media_uq UNIQUE (element_id, media_id),
    CONSTRAINT element_media_role_check CHECK (role IN ('detail', 'reference', 'sheet')),
    CONSTRAINT element_media_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_element_media_element_created
    ON public.element_media (element_id, created_at);

CREATE INDEX IF NOT EXISTS idx_element_media_media_id
    ON public.element_media (media_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_element_media_single_primary
    ON public.element_media (element_id)
    WHERE (is_primary = true);

ALTER TABLE public.element_media ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.element_media FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.element_media TO service_role;

-- 3c. Backfill public.character_media from public.workflow_media (preserving is_primary & metadata)
INSERT INTO public.character_media (
    character_id,
    media_id,
    role,
    is_primary,
    metadata,
    created_at
)
SELECT
    c.id,
    wm.media_id,
    CASE
        WHEN wm.role IN ('sheet', 'detail', 'avatar', 'turnaround', 'reference') THEN wm.role
        ELSE 'detail'
    END,
    COALESCE(wm.is_primary, false),
    CASE
        WHEN wm.metadata IS NOT NULL AND jsonb_typeof(wm.metadata) = 'object' THEN wm.metadata
        ELSE '{}'::jsonb
    END,
    COALESCE(wm.created_at, now())
FROM public.characters c
JOIN public.workflow_media wm
  ON wm.workflow_id = c.workflow_id
WHERE c.workflow_id IS NOT NULL
ORDER BY wm.is_primary DESC, wm.created_at ASC
ON CONFLICT (character_id, media_id) DO NOTHING;

-- Sync characters.primary_media_id from backfilled primary rows
UPDATE public.characters c
SET primary_media_id = cm.media_id
FROM public.character_media cm
WHERE cm.character_id = c.id
  AND cm.is_primary = true
  AND c.primary_media_id IS DISTINCT FROM cm.media_id;

-- 3d. Backfill public.element_media from public.workflow_media (preserving is_primary & metadata)
INSERT INTO public.element_media (
    element_id,
    media_id,
    role,
    is_primary,
    metadata,
    created_at
)
SELECT
    e.id,
    wm.media_id,
    CASE
        WHEN wm.role IN ('detail', 'reference', 'sheet') THEN wm.role
        ELSE 'detail'
    END,
    COALESCE(wm.is_primary, false),
    CASE
        WHEN wm.metadata IS NOT NULL AND jsonb_typeof(wm.metadata) = 'object' THEN wm.metadata
        ELSE '{}'::jsonb
    END,
    COALESCE(wm.created_at, now())
FROM public.element e
JOIN public.workflow_media wm
  ON wm.workflow_id = e.workflow_id
WHERE e.workflow_id IS NOT NULL
ORDER BY wm.is_primary DESC, wm.created_at ASC
ON CONFLICT (element_id, media_id) DO NOTHING;

-- Sync element.primary_media_id from backfilled primary rows
UPDATE public.element e
SET primary_media_id = em.media_id
FROM public.element_media em
WHERE em.element_id = e.id
  AND em.is_primary = true
  AND e.primary_media_id IS DISTINCT FROM em.media_id;

-- =============================================================================
-- 4. Upgrade unlink_workflow_media_and_reap_orphan (3-Table Cross-Junction Safe)
-- =============================================================================

CREATE OR REPLACE FUNCTION public.unlink_workflow_media_and_reap_orphan(
    p_workflow_id uuid,
    p_media_id    uuid,
    p_role        text DEFAULT NULL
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
    IF p_workflow_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_workflow_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock public.media FOR UPDATE to coordinate with concurrent attach/unlink across all 3 tables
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

    -- 2. Check if any relation being removed was primary for this workflow
    SELECT COALESCE(bool_or(is_primary), false)
    INTO v_was_primary
    FROM public.workflow_media
    WHERE workflow_id = p_workflow_id
      AND media_id = p_media_id
      AND (p_role IS NULL OR role = p_role);

    -- 3. Delete matching workflow_media relation(s)
    DELETE FROM public.workflow_media
    WHERE workflow_id = p_workflow_id
      AND media_id = p_media_id
      AND (p_role IS NULL OR role = p_role);

    GET DIAGNOSTICS v_deleted_relation_count = ROW_COUNT;

    -- 4. Count remaining links across ALL 3 junction tables (workflow_media + character_media + element_media)
    SELECT
        (SELECT count(*) FROM public.workflow_media  WHERE media_id = p_media_id) +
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

    -- 5. Clear primary pin with zero auto-promotion when removed relation was primary
    IF v_was_primary THEN
        UPDATE public.workflow_media
        SET is_primary = false
        WHERE workflow_id = p_workflow_id
          AND is_primary = true;
    END IF;

    -- 6. Reap public.media ONLY when zero references remain across all 3 junction tables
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

COMMENT ON FUNCTION public.unlink_workflow_media_and_reap_orphan(uuid, uuid, text) IS
    'Atomically unlinks a workflow_media relation under media FOR UPDATE lock and reaps public.media iff zero links remain across workflow_media, character_media, and element_media.';

REVOKE ALL ON FUNCTION public.unlink_workflow_media_and_reap_orphan(uuid, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_workflow_media_and_reap_orphan(uuid, uuid, text)
    TO service_role;

-- =============================================================================
-- 5. Character Media Atomic RPCs
-- =============================================================================

-- 5a. attach_character_media
CREATE OR REPLACE FUNCTION public.attach_character_media(
    p_character_id uuid,
    p_media_id     uuid,
    p_role         text    DEFAULT 'detail',
    p_max_allowed  int     DEFAULT NULL,
    p_auto_primary boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_is_existing    BOOLEAN := false;
    v_existing_role  TEXT;
    v_effective_role TEXT;
    v_current_count  INT;
    v_is_primary     BOOLEAN := false;
    v_has_primary    BOOLEAN;
    v_post_count     INT;
BEGIN
    IF p_character_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_character_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent character FIRST (consistent parent -> media lock ordering)
    PERFORM 1
    FROM public.characters
    WHERE id = p_character_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Character % not found', p_character_id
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

    -- 3. Check if (character_id, media_id) relation already exists
    SELECT role, is_primary
    INTO v_existing_role, v_is_primary
    FROM public.character_media
    WHERE character_id = p_character_id
      AND media_id = p_media_id;

    v_is_existing := FOUND;

    -- 4. Count current relations for requested role
    SELECT count(*)
    INTO v_current_count
    FROM public.character_media
    WHERE character_id = p_character_id
      AND role = p_role;

    IF NOT v_is_existing THEN
        -- Enforce role quota strictly on genuinely new attachments
        IF p_max_allowed IS NOT NULL AND v_current_count >= p_max_allowed THEN
            RAISE EXCEPTION 'Maximum % reference images allowed per character. Current: %', p_max_allowed, v_current_count
                USING ERRCODE = '23514', -- check_violation
                      HINT = 'character_media_quota_exceeded';
        END IF;

        IF COALESCE(p_auto_primary, true) THEN
            SELECT EXISTS (
                SELECT 1
                FROM public.character_media
                WHERE character_id = p_character_id
                  AND is_primary = true
            ) INTO v_has_primary;

            v_is_primary := NOT v_has_primary;
        ELSE
            v_is_primary := false;
        END IF;

        INSERT INTO public.character_media (
            character_id,
            media_id,
            role,
            is_primary,
            metadata,
            created_at
        )
        VALUES (
            p_character_id,
            p_media_id,
            p_role,
            v_is_primary,
            '{}'::jsonb,
            now()
        );

        IF v_is_primary THEN
            UPDATE public.characters
            SET primary_media_id = p_media_id
            WHERE id = p_character_id;
        END IF;

        v_effective_role := p_role;
        v_post_count := v_current_count + 1;
    ELSE
        -- Idempotent re-attach: preserve existing role & primary state without consuming quota
        v_effective_role := v_existing_role;
        v_post_count := v_current_count;
    END IF;

    RETURN jsonb_build_object(
        'character_id',  p_character_id,
        'media_id',      p_media_id,
        'role',          v_effective_role,
        'is_primary',    v_is_primary,
        'current_count', v_post_count,
        'max_allowed',   p_max_allowed,
        'is_existing',   v_is_existing
    );
END;
$$;

COMMENT ON FUNCTION public.attach_character_media(uuid, uuid, text, int, boolean) IS
    'Atomically attaches media to a character with role quota enforcement, idempotency, FOR KEY SHARE coordination against 3-table reap, and optional auto-primary sync.';

REVOKE ALL ON FUNCTION public.attach_character_media(uuid, uuid, text, int, boolean)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_character_media(uuid, uuid, text, int, boolean)
    TO service_role;

-- 5b. set_character_primary_media
CREATE OR REPLACE FUNCTION public.set_character_primary_media(
    p_character_id uuid,
    p_media_id     uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_relation_exists BOOLEAN;
BEGIN
    IF p_character_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_character_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent character to serialize concurrent primary switches
    PERFORM 1
    FROM public.characters
    WHERE id = p_character_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Character % not found', p_character_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 2. Verify media is linked to this character
    SELECT EXISTS (
        SELECT 1
        FROM public.character_media
        WHERE character_id = p_character_id
          AND media_id = p_media_id
    ) INTO v_relation_exists;

    IF NOT v_relation_exists THEN
        RAISE EXCEPTION 'Media % is not associated with character %', p_media_id, p_character_id
            USING ERRCODE = 'P0002';
    END IF;

    -- 3. Clear existing primary pin before setting new one (preserves idx_character_media_single_primary)
    UPDATE public.character_media
    SET is_primary = false
    WHERE character_id = p_character_id
      AND is_primary = true
      AND media_id <> p_media_id;

    -- 4. Set new primary pin and sync characters.primary_media_id
    UPDATE public.character_media
    SET is_primary = true
    WHERE character_id = p_character_id
      AND media_id = p_media_id;

    UPDATE public.characters
    SET primary_media_id = p_media_id
    WHERE id = p_character_id;

    RETURN jsonb_build_object(
        'character_id', p_character_id,
        'media_id',     p_media_id,
        'is_primary',   true
    );
END;
$$;

COMMENT ON FUNCTION public.set_character_primary_media(uuid, uuid) IS
    'Atomically sets the primary cover media for a character, syncing character_media.is_primary and characters.primary_media_id.';

REVOKE ALL ON FUNCTION public.set_character_primary_media(uuid, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_character_primary_media(uuid, uuid)
    TO service_role;

-- 5c. set_character_primary_media_if_none
CREATE OR REPLACE FUNCTION public.set_character_primary_media_if_none(
    p_character_id uuid,
    p_media_id     uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_relation_exists BOOLEAN;
    v_has_primary     BOOLEAN;
BEGIN
    IF p_character_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_character_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent character
    PERFORM 1
    FROM public.characters
    WHERE id = p_character_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Character % not found', p_character_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 2. Verify media is linked to this character
    SELECT EXISTS (
        SELECT 1
        FROM public.character_media
        WHERE character_id = p_character_id
          AND media_id = p_media_id
    ) INTO v_relation_exists;

    IF NOT v_relation_exists THEN
        RAISE EXCEPTION 'Media % is not associated with character %', p_media_id, p_character_id
            USING ERRCODE = 'P0002';
    END IF;

    -- 3. Preserve existing cover if already established
    SELECT EXISTS (
        SELECT 1
        FROM public.character_media
        WHERE character_id = p_character_id
          AND is_primary = true
    ) INTO v_has_primary;

    IF v_has_primary THEN
        RETURN jsonb_build_object(
            'character_id', p_character_id,
            'media_id',     p_media_id,
            'is_primary',   false,
            'established',  false
        );
    END IF;

    -- 4. Claim primary cover atomically
    UPDATE public.character_media
    SET is_primary = true
    WHERE character_id = p_character_id
      AND media_id = p_media_id;

    UPDATE public.characters
    SET primary_media_id = p_media_id
    WHERE id = p_character_id;

    RETURN jsonb_build_object(
        'character_id', p_character_id,
        'media_id',     p_media_id,
        'is_primary',   true,
        'established',  true
    );
END;
$$;

COMMENT ON FUNCTION public.set_character_primary_media_if_none(uuid, uuid) IS
    'Atomically claims the primary cover slot for a character iff no primary media currently exists.';

REVOKE ALL ON FUNCTION public.set_character_primary_media_if_none(uuid, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_character_primary_media_if_none(uuid, uuid)
    TO service_role;

-- 5d. unlink_character_media_and_reap_orphan (3-Table Cross-Junction Safe)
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

    -- 5. Count remaining links across ALL 3 junction tables
    SELECT
        (SELECT count(*) FROM public.workflow_media  WHERE media_id = p_media_id) +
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
    'Atomically unlinks a character_media relation under character + media FOR UPDATE locks, clears characters.primary_media_id if matched, and reaps public.media iff zero links remain across workflow_media, character_media, and element_media.';

REVOKE ALL ON FUNCTION public.unlink_character_media_and_reap_orphan(uuid, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_character_media_and_reap_orphan(uuid, uuid, text)
    TO service_role;

-- =============================================================================
-- 6. Element Media Atomic RPCs
-- =============================================================================

-- 6a. attach_element_media
CREATE OR REPLACE FUNCTION public.attach_element_media(
    p_element_id   uuid,
    p_media_id     uuid,
    p_role         text    DEFAULT 'detail',
    p_max_allowed  int     DEFAULT NULL,
    p_auto_primary boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_is_existing    BOOLEAN := false;
    v_existing_role  TEXT;
    v_effective_role TEXT;
    v_current_count  INT;
    v_is_primary     BOOLEAN := false;
    v_has_primary    BOOLEAN;
    v_post_count     INT;
BEGIN
    IF p_element_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_element_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent element FIRST (consistent parent -> media lock ordering)
    PERFORM 1
    FROM public.element
    WHERE id = p_element_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Element % not found', p_element_id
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

    -- 3. Check if (element_id, media_id) relation already exists
    SELECT role, is_primary
    INTO v_existing_role, v_is_primary
    FROM public.element_media
    WHERE element_id = p_element_id
      AND media_id = p_media_id;

    v_is_existing := FOUND;

    -- 4. Count current relations for requested role
    SELECT count(*)
    INTO v_current_count
    FROM public.element_media
    WHERE element_id = p_element_id
      AND role = p_role;

    IF NOT v_is_existing THEN
        -- Enforce role quota strictly on genuinely new attachments
        IF p_max_allowed IS NOT NULL AND v_current_count >= p_max_allowed THEN
            RAISE EXCEPTION 'Maximum % reference images allowed per element. Current: %', p_max_allowed, v_current_count
                USING ERRCODE = '23514', -- check_violation
                      HINT = 'element_media_quota_exceeded';
        END IF;

        IF COALESCE(p_auto_primary, true) THEN
            SELECT EXISTS (
                SELECT 1
                FROM public.element_media
                WHERE element_id = p_element_id
                  AND is_primary = true
            ) INTO v_has_primary;

            v_is_primary := NOT v_has_primary;
        ELSE
            v_is_primary := false;
        END IF;

        INSERT INTO public.element_media (
            element_id,
            media_id,
            role,
            is_primary,
            metadata,
            created_at
        )
        VALUES (
            p_element_id,
            p_media_id,
            p_role,
            v_is_primary,
            '{}'::jsonb,
            now()
        );

        IF v_is_primary THEN
            UPDATE public.element
            SET primary_media_id = p_media_id
            WHERE id = p_element_id;
        END IF;

        v_effective_role := p_role;
        v_post_count := v_current_count + 1;
    ELSE
        -- Idempotent re-attach: preserve existing role & primary state without consuming quota
        v_effective_role := v_existing_role;
        v_post_count := v_current_count;
    END IF;

    RETURN jsonb_build_object(
        'element_id',    p_element_id,
        'media_id',      p_media_id,
        'role',          v_effective_role,
        'is_primary',    v_is_primary,
        'current_count', v_post_count,
        'max_allowed',   p_max_allowed,
        'is_existing',   v_is_existing
    );
END;
$$;

COMMENT ON FUNCTION public.attach_element_media(uuid, uuid, text, int, boolean) IS
    'Atomically attaches media to an element with role quota enforcement, idempotency, FOR KEY SHARE coordination against 3-table reap, and optional auto-primary sync.';

REVOKE ALL ON FUNCTION public.attach_element_media(uuid, uuid, text, int, boolean)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_element_media(uuid, uuid, text, int, boolean)
    TO service_role;

-- 6b. set_element_primary_media
CREATE OR REPLACE FUNCTION public.set_element_primary_media(
    p_element_id uuid,
    p_media_id   uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_relation_exists BOOLEAN;
BEGIN
    IF p_element_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_element_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent element to serialize concurrent primary switches
    PERFORM 1
    FROM public.element
    WHERE id = p_element_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Element % not found', p_element_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 2. Verify media is linked to this element
    SELECT EXISTS (
        SELECT 1
        FROM public.element_media
        WHERE element_id = p_element_id
          AND media_id = p_media_id
    ) INTO v_relation_exists;

    IF NOT v_relation_exists THEN
        RAISE EXCEPTION 'Media % is not associated with element %', p_media_id, p_element_id
            USING ERRCODE = 'P0002';
    END IF;

    -- 3. Clear existing primary pin before setting new one (preserves idx_element_media_single_primary)
    UPDATE public.element_media
    SET is_primary = false
    WHERE element_id = p_element_id
      AND is_primary = true
      AND media_id <> p_media_id;

    -- 4. Set new primary pin and sync element.primary_media_id
    UPDATE public.element_media
    SET is_primary = true
    WHERE element_id = p_element_id
      AND media_id = p_media_id;

    UPDATE public.element
    SET primary_media_id = p_media_id
    WHERE id = p_element_id;

    RETURN jsonb_build_object(
        'element_id', p_element_id,
        'media_id',   p_media_id,
        'is_primary', true
    );
END;
$$;

COMMENT ON FUNCTION public.set_element_primary_media(uuid, uuid) IS
    'Atomically sets the primary cover media for an element, syncing element_media.is_primary and element.primary_media_id.';

REVOKE ALL ON FUNCTION public.set_element_primary_media(uuid, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_element_primary_media(uuid, uuid)
    TO service_role;

-- 6c. set_element_primary_media_if_none
CREATE OR REPLACE FUNCTION public.set_element_primary_media_if_none(
    p_element_id uuid,
    p_media_id   uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_relation_exists BOOLEAN;
    v_has_primary     BOOLEAN;
BEGIN
    IF p_element_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_element_id and p_media_id are required'
            USING ERRCODE = '22004'; -- null_value_not_allowed
    END IF;

    -- 1. Lock parent element
    PERFORM 1
    FROM public.element
    WHERE id = p_element_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Element % not found', p_element_id
            USING ERRCODE = 'P0002'; -- no_data_found
    END IF;

    -- 2. Verify media is linked to this element
    SELECT EXISTS (
        SELECT 1
        FROM public.element_media
        WHERE element_id = p_element_id
          AND media_id = p_media_id
    ) INTO v_relation_exists;

    IF NOT v_relation_exists THEN
        RAISE EXCEPTION 'Media % is not associated with element %', p_media_id, p_element_id
            USING ERRCODE = 'P0002';
    END IF;

    -- 3. Preserve existing cover if already established
    SELECT EXISTS (
        SELECT 1
        FROM public.element_media
        WHERE element_id = p_element_id
          AND is_primary = true
    ) INTO v_has_primary;

    IF v_has_primary THEN
        RETURN jsonb_build_object(
            'element_id',  p_element_id,
            'media_id',    p_media_id,
            'is_primary',  false,
            'established', false
        );
    END IF;

    -- 4. Claim primary cover atomically
    UPDATE public.element_media
    SET is_primary = true
    WHERE element_id = p_element_id
      AND media_id = p_media_id;

    UPDATE public.element
    SET primary_media_id = p_media_id
    WHERE id = p_element_id;

    RETURN jsonb_build_object(
        'element_id',  p_element_id,
        'media_id',    p_media_id,
        'is_primary',  true,
        'established', true
    );
END;
$$;

COMMENT ON FUNCTION public.set_element_primary_media_if_none(uuid, uuid) IS
    'Atomically claims the primary cover slot for an element iff no primary media currently exists.';

REVOKE ALL ON FUNCTION public.set_element_primary_media_if_none(uuid, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_element_primary_media_if_none(uuid, uuid)
    TO service_role;

-- 6d. unlink_element_media_and_reap_orphan (3-Table Cross-Junction Safe)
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

    -- 5. Count remaining links across ALL 3 junction tables
    SELECT
        (SELECT count(*) FROM public.workflow_media  WHERE media_id = p_media_id) +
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
    'Atomically unlinks an element_media relation under element + media FOR UPDATE locks, clears element.primary_media_id if matched, and reaps public.media iff zero links remain across workflow_media, character_media, and element_media.';

REVOKE ALL ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid, text)
    TO service_role;

-- Notify PostgREST to refresh its schema cache upon COMMIT
NOTIFY pgrst, 'reload schema';

COMMIT;
