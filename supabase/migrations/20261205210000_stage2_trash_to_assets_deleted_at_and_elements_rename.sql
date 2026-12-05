-- =============================================================================
-- Stage 2 Migration:
--   1. Collapse public.trash -> public.assets.deleted_at (backfill 422 rows,
--      add partial active/trashed indexes, drop public.trash).
--   2. Rename public.element -> public.elements (consistent plural naming).
--   3. Deduplicate 3-table orphan reaping into public.reap_media_if_orphan(uuid)
--      and update all element/character/asset RPCs.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Collapse public.trash -> public.assets.deleted_at
-- -----------------------------------------------------------------------------
ALTER TABLE public.assets
    ADD COLUMN IF NOT EXISTS deleted_at timestamptz NULL;

DO $$
BEGIN
    IF to_regclass('public.trash') IS NOT NULL THEN
        UPDATE public.assets AS a
        SET deleted_at = t.deleted_at
        FROM public.trash AS t
        WHERE t.asset_id = a.id
          AND a.deleted_at IS NULL;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_assets_active_project
    ON public.assets (project_id, create_time DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_assets_trashed_user
    ON public.assets (user_id, deleted_at DESC)
    WHERE deleted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_assets_trashed_project
    ON public.assets (project_id, deleted_at DESC)
    WHERE deleted_at IS NOT NULL;

DROP TABLE IF EXISTS public.trash CASCADE;

-- -----------------------------------------------------------------------------
-- 2. Rename public.element -> public.elements
-- -----------------------------------------------------------------------------
DO $$
BEGIN
    IF to_regclass('public.element') IS NOT NULL AND to_regclass('public.elements') IS NULL THEN
        ALTER TABLE public.element RENAME TO elements;
    END IF;
END $$;

ALTER TABLE public.elements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.elements FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.elements TO service_role;

-- -----------------------------------------------------------------------------
-- 3. Shared internal helper: public.reap_media_if_orphan(uuid)
--    Caller must hold FOR UPDATE lock on public.media(p_media_id) first.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reap_media_if_orphan(p_media_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_media_url       TEXT;
    v_remaining_links INT := 0;
BEGIN
    SELECT url
    INTO v_media_url
    FROM public.media
    WHERE id = p_media_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'is_orphan',       false,
            'storage_url',     null,
            'remaining_links', 0
        );
    END IF;

    SELECT
        (SELECT count(*) FROM public.asset_media     WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.character_media WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.element_media   WHERE media_id = p_media_id)
    INTO v_remaining_links;

    IF v_remaining_links = 0 THEN
        DELETE FROM public.media WHERE id = p_media_id;
        RETURN jsonb_build_object(
            'is_orphan',       true,
            'storage_url',     v_media_url,
            'remaining_links', 0
        );
    END IF;

    RETURN jsonb_build_object(
        'is_orphan',       false,
        'storage_url',     null,
        'remaining_links', v_remaining_links
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.reap_media_if_orphan(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reap_media_if_orphan(uuid) TO service_role;

-- -----------------------------------------------------------------------------
-- 4. Update element RPCs to reference public.elements
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.attach_element_media(
    p_element_id uuid,
    p_media_id uuid,
    p_role text DEFAULT 'detail'::text,
    p_max_allowed integer DEFAULT NULL::integer,
    p_auto_primary boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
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
            USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.elements WHERE id = p_element_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Element % not found', p_element_id USING ERRCODE = 'P0002';
    END IF;

    PERFORM 1 FROM public.media WHERE id = p_media_id FOR KEY SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Media % not found', p_media_id USING ERRCODE = 'P0002';
    END IF;

    SELECT role, is_primary
    INTO v_existing_role, v_is_primary
    FROM public.element_media
    WHERE element_id = p_element_id AND media_id = p_media_id;
    v_is_existing := FOUND;

    SELECT count(*) INTO v_current_count
    FROM public.element_media
    WHERE element_id = p_element_id AND role = p_role;

    IF NOT v_is_existing THEN
        IF p_max_allowed IS NOT NULL AND v_current_count >= p_max_allowed THEN
            RAISE EXCEPTION 'Maximum % reference images allowed per element. Current: %', p_max_allowed, v_current_count
                USING ERRCODE = '23514', HINT = 'element_media_quota_exceeded';
        END IF;

        IF COALESCE(p_auto_primary, true) THEN
            SELECT EXISTS (
                SELECT 1 FROM public.element_media WHERE element_id = p_element_id AND is_primary = true
            ) INTO v_has_primary;
            v_is_primary := NOT v_has_primary;
        ELSE
            v_is_primary := false;
        END IF;

        INSERT INTO public.element_media (element_id, media_id, role, is_primary, metadata, created_at)
        VALUES (p_element_id, p_media_id, p_role, v_is_primary, '{}'::jsonb, now());

        v_effective_role := p_role;
        v_post_count := v_current_count + 1;
    ELSE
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
$function$;

REVOKE ALL ON FUNCTION public.attach_element_media(uuid, uuid, text, integer, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_element_media(uuid, uuid, text, integer, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.set_element_primary_media(p_element_id uuid, p_media_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_relation_exists BOOLEAN;
BEGIN
    IF p_element_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_element_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.elements WHERE id = p_element_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Element % not found', p_element_id USING ERRCODE = 'P0002';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.element_media WHERE element_id = p_element_id AND media_id = p_media_id
    ) INTO v_relation_exists;
    IF NOT v_relation_exists THEN
        RAISE EXCEPTION 'Media % is not associated with element %', p_media_id, p_element_id USING ERRCODE = 'P0002';
    END IF;

    UPDATE public.element_media
    SET is_primary = false
    WHERE element_id = p_element_id AND is_primary = true AND media_id <> p_media_id;

    UPDATE public.element_media
    SET is_primary = true
    WHERE element_id = p_element_id AND media_id = p_media_id;

    RETURN jsonb_build_object('element_id', p_element_id, 'media_id', p_media_id, 'is_primary', true);
END;
$function$;

REVOKE ALL ON FUNCTION public.set_element_primary_media(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_element_primary_media(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.set_element_primary_media_if_none(p_element_id uuid, p_media_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_relation_exists BOOLEAN;
    v_has_primary     BOOLEAN;
BEGIN
    IF p_element_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_element_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.elements WHERE id = p_element_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Element % not found', p_element_id USING ERRCODE = 'P0002';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.element_media WHERE element_id = p_element_id AND media_id = p_media_id
    ) INTO v_relation_exists;
    IF NOT v_relation_exists THEN
        RAISE EXCEPTION 'Media % is not associated with element %', p_media_id, p_element_id USING ERRCODE = 'P0002';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.element_media WHERE element_id = p_element_id AND is_primary = true
    ) INTO v_has_primary;

    IF v_has_primary THEN
        RETURN jsonb_build_object('element_id', p_element_id, 'media_id', p_media_id, 'is_primary', false, 'established', false);
    END IF;

    UPDATE public.element_media
    SET is_primary = true
    WHERE element_id = p_element_id AND media_id = p_media_id;

    RETURN jsonb_build_object('element_id', p_element_id, 'media_id', p_media_id, 'is_primary', true, 'established', true);
END;
$function$;

REVOKE ALL ON FUNCTION public.set_element_primary_media_if_none(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_element_primary_media_if_none(uuid, uuid) TO service_role;

-- -----------------------------------------------------------------------------
-- 5. Refactor all 3 unlink_*_and_reap_orphan RPCs to delegate to reap_media_if_orphan
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.unlink_asset_media_and_reap_orphan(
    p_asset_id uuid,
    p_media_id uuid,
    p_role text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_was_primary            BOOLEAN := false;
    v_remaining_links        INT := 0;
    v_deleted_relation_count INT := 0;
    v_reap                   JSONB;
BEGIN
    IF p_asset_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_asset_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.assets WHERE id = p_asset_id FOR UPDATE;

    PERFORM 1 FROM public.media WHERE id = p_media_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'unlinked', false, 'is_orphan', false, 'storage_url', null,
            'remaining_links', 0, 'reason', 'media_not_found'
        );
    END IF;

    SELECT COALESCE(bool_or(is_primary), false) INTO v_was_primary
    FROM public.asset_media
    WHERE asset_id = p_asset_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);

    DELETE FROM public.asset_media
    WHERE asset_id = p_asset_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);
    GET DIAGNOSTICS v_deleted_relation_count = ROW_COUNT;

    IF v_deleted_relation_count = 0 THEN
        SELECT
            (SELECT count(*) FROM public.asset_media     WHERE media_id = p_media_id) +
            (SELECT count(*) FROM public.character_media WHERE media_id = p_media_id) +
            (SELECT count(*) FROM public.element_media   WHERE media_id = p_media_id)
        INTO v_remaining_links;

        RETURN jsonb_build_object(
            'unlinked', false, 'is_orphan', false, 'storage_url', null,
            'remaining_links', v_remaining_links, 'reason', 'relation_not_found'
        );
    END IF;

    IF v_was_primary THEN
        UPDATE public.asset_media SET is_primary = false
        WHERE asset_id = p_asset_id AND is_primary = true;
    END IF;

    v_reap := public.reap_media_if_orphan(p_media_id);

    RETURN jsonb_build_object(
        'unlinked',        true,
        'is_orphan',       (v_reap->>'is_orphan')::boolean,
        'storage_url',     v_reap->>'storage_url',
        'remaining_links', (v_reap->>'remaining_links')::int,
        'was_primary',     v_was_primary
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.unlink_asset_media_and_reap_orphan(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_asset_media_and_reap_orphan(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.unlink_character_media_and_reap_orphan(
    p_character_id uuid,
    p_media_id uuid,
    p_role text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_was_primary            BOOLEAN := false;
    v_remaining_links        INT := 0;
    v_deleted_relation_count INT := 0;
    v_reap                   JSONB;
BEGIN
    IF p_character_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_character_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.characters WHERE id = p_character_id FOR UPDATE;

    PERFORM 1 FROM public.media WHERE id = p_media_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'unlinked', false, 'is_orphan', false, 'storage_url', null,
            'remaining_links', 0, 'reason', 'media_not_found'
        );
    END IF;

    SELECT COALESCE(bool_or(is_primary), false) INTO v_was_primary
    FROM public.character_media
    WHERE character_id = p_character_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);

    DELETE FROM public.character_media
    WHERE character_id = p_character_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);
    GET DIAGNOSTICS v_deleted_relation_count = ROW_COUNT;

    IF v_deleted_relation_count = 0 THEN
        SELECT
            (SELECT count(*) FROM public.asset_media     WHERE media_id = p_media_id) +
            (SELECT count(*) FROM public.character_media WHERE media_id = p_media_id) +
            (SELECT count(*) FROM public.element_media   WHERE media_id = p_media_id)
        INTO v_remaining_links;

        RETURN jsonb_build_object(
            'unlinked', false, 'is_orphan', false, 'storage_url', null,
            'remaining_links', v_remaining_links, 'reason', 'relation_not_found'
        );
    END IF;

    IF v_was_primary THEN
        UPDATE public.character_media SET is_primary = false
        WHERE character_id = p_character_id AND is_primary = true;
    END IF;

    v_reap := public.reap_media_if_orphan(p_media_id);

    RETURN jsonb_build_object(
        'unlinked',        true,
        'is_orphan',       (v_reap->>'is_orphan')::boolean,
        'storage_url',     v_reap->>'storage_url',
        'remaining_links', (v_reap->>'remaining_links')::int,
        'was_primary',     v_was_primary
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.unlink_character_media_and_reap_orphan(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_character_media_and_reap_orphan(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.unlink_element_media_and_reap_orphan(
    p_element_id uuid,
    p_media_id uuid,
    p_role text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_was_primary            BOOLEAN := false;
    v_remaining_links        INT := 0;
    v_deleted_relation_count INT := 0;
    v_reap                   JSONB;
BEGIN
    IF p_element_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_element_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.elements WHERE id = p_element_id FOR UPDATE;

    PERFORM 1 FROM public.media WHERE id = p_media_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'unlinked', false, 'is_orphan', false, 'storage_url', null,
            'remaining_links', 0, 'reason', 'media_not_found'
        );
    END IF;

    SELECT COALESCE(bool_or(is_primary), false) INTO v_was_primary
    FROM public.element_media
    WHERE element_id = p_element_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);

    DELETE FROM public.element_media
    WHERE element_id = p_element_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);
    GET DIAGNOSTICS v_deleted_relation_count = ROW_COUNT;

    IF v_deleted_relation_count = 0 THEN
        SELECT
            (SELECT count(*) FROM public.asset_media     WHERE media_id = p_media_id) +
            (SELECT count(*) FROM public.character_media WHERE media_id = p_media_id) +
            (SELECT count(*) FROM public.element_media   WHERE media_id = p_media_id)
        INTO v_remaining_links;

        RETURN jsonb_build_object(
            'unlinked', false, 'is_orphan', false, 'storage_url', null,
            'remaining_links', v_remaining_links, 'reason', 'relation_not_found'
        );
    END IF;

    IF v_was_primary THEN
        UPDATE public.element_media SET is_primary = false
        WHERE element_id = p_element_id AND is_primary = true;
    END IF;

    v_reap := public.reap_media_if_orphan(p_media_id);

    RETURN jsonb_build_object(
        'unlinked',        true,
        'is_orphan',       (v_reap->>'is_orphan')::boolean,
        'storage_url',     v_reap->>'storage_url',
        'remaining_links', (v_reap->>'remaining_links')::int,
        'was_primary',     v_was_primary
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid, text) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
