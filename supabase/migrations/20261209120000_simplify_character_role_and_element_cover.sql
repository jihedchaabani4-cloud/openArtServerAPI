-- =============================================================================
-- Migration: Simplify character_media (pure role-only) & element_media (pure is_cover-only)
-- Ticket: #23 (T1 of Spec #22)
--
--   1. public.character_media:
--      - Drop idx_character_media_single_primary & column is_primary
--      - Narrow character_media_role_check to ('sheet', 'detail')
--      - Drop obsolete set_character_primary_media(_if_none) RPCs
--      - Replace attach_character_media(uuid, uuid, text, integer) with
--        role-only semantics (re-attaching as 'sheet' promotes role & created_at)
--      - Update unlink_character_media_and_reap_orphan(uuid, uuid, text) to
--        remove is_primary / was_primary
--   2. public.element_media:
--      - Drop element_media_role_check & column role
--      - Rename is_primary -> is_cover & replace single-cover unique index
--      - Replace attach_element_media(uuid, uuid, integer DEFAULT 6, boolean DEFAULT true)
--      - Replace set_element_primary_media(_if_none) -> set_element_cover_media(_if_none)
--      - Replace unlink_element_media_and_reap_orphan(uuid, uuid) returning was_cover
--
--   Untouched: public.asset_media, public.reap_media_if_orphan, and all asset RPCs.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. public.character_media — pure role ('sheet' | 'detail'), NO is_primary
-- -----------------------------------------------------------------------------

DROP INDEX IF EXISTS public.idx_character_media_single_primary;

ALTER TABLE public.character_media
    DROP COLUMN IF EXISTS is_primary;

ALTER TABLE public.character_media
    DROP CONSTRAINT IF EXISTS character_media_role_check;

ALTER TABLE public.character_media
    ADD CONSTRAINT character_media_role_check
    CHECK (role = ANY (ARRAY['sheet'::text, 'detail'::text]));

DROP FUNCTION IF EXISTS public.set_character_primary_media(uuid, uuid);
DROP FUNCTION IF EXISTS public.set_character_primary_media_if_none(uuid, uuid);
DROP FUNCTION IF EXISTS public.attach_character_media(uuid, uuid, text, integer, boolean);

CREATE OR REPLACE FUNCTION public.attach_character_media(
    p_character_id uuid,
    p_media_id uuid,
    p_role text DEFAULT 'detail'::text,
    p_max_allowed integer DEFAULT NULL::integer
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
    v_post_count     INT;
BEGIN
    IF p_character_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_character_id and p_media_id are required'
            USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.characters WHERE id = p_character_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Character % not found', p_character_id USING ERRCODE = 'P0002';
    END IF;

    PERFORM 1 FROM public.media WHERE id = p_media_id FOR KEY SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Media % not found', p_media_id USING ERRCODE = 'P0002';
    END IF;

    IF p_role IS NULL OR p_role NOT IN ('sheet', 'detail') THEN
        RAISE EXCEPTION 'Invalid character_media role: %. Allowed roles: sheet, detail', p_role
            USING ERRCODE = '22023';
    END IF;

    SELECT role
    INTO v_existing_role
    FROM public.character_media
    WHERE character_id = p_character_id AND media_id = p_media_id;
    v_is_existing := FOUND;

    IF v_is_existing THEN
        IF p_role = 'sheet' THEN
            UPDATE public.character_media
            SET role = 'sheet', created_at = now()
            WHERE character_id = p_character_id AND media_id = p_media_id;
            v_effective_role := 'sheet';
        ELSE
            v_effective_role := v_existing_role;
        END IF;

        SELECT count(*) INTO v_post_count
        FROM public.character_media
        WHERE character_id = p_character_id AND role = v_effective_role;
    ELSE
        SELECT count(*) INTO v_current_count
        FROM public.character_media
        WHERE character_id = p_character_id AND role = p_role;

        IF p_max_allowed IS NOT NULL AND v_current_count >= p_max_allowed THEN
            RAISE EXCEPTION 'Maximum % reference images allowed per character. Current: %', p_max_allowed, v_current_count
                USING ERRCODE = '23514', HINT = 'character_media_quota_exceeded';
        END IF;

        INSERT INTO public.character_media (character_id, media_id, role, metadata, created_at)
        VALUES (p_character_id, p_media_id, p_role, '{}'::jsonb, now());

        v_effective_role := p_role;
        v_post_count := v_current_count + 1;
    END IF;

    RETURN jsonb_build_object(
        'character_id',  p_character_id,
        'media_id',      p_media_id,
        'role',          v_effective_role,
        'current_count', v_post_count,
        'max_allowed',   p_max_allowed,
        'is_existing',   v_is_existing
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.attach_character_media(uuid, uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_character_media(uuid, uuid, text, integer) TO service_role;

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

    DELETE FROM public.character_media
    WHERE character_id = p_character_id
      AND media_id = p_media_id
      AND (p_role IS NULL OR role = p_role);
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

    v_reap := public.reap_media_if_orphan(p_media_id);

    RETURN jsonb_build_object(
        'unlinked',        true,
        'is_orphan',       (v_reap->>'is_orphan')::boolean,
        'storage_url',     v_reap->>'storage_url',
        'remaining_links', (v_reap->>'remaining_links')::int
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.unlink_character_media_and_reap_orphan(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_character_media_and_reap_orphan(uuid, uuid, text) TO service_role;

-- -----------------------------------------------------------------------------
-- 2. public.element_media — pure is_cover only, NO role, flat max 6
-- -----------------------------------------------------------------------------

ALTER TABLE public.element_media
    DROP CONSTRAINT IF EXISTS element_media_role_check;

ALTER TABLE public.element_media
    DROP COLUMN IF EXISTS role;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'element_media'
          AND column_name = 'is_primary'
    ) THEN
        ALTER TABLE public.element_media RENAME COLUMN is_primary TO is_cover;
    END IF;
END $$;

DROP INDEX IF EXISTS public.idx_element_media_single_primary;

CREATE UNIQUE INDEX IF NOT EXISTS idx_element_media_single_cover
    ON public.element_media (element_id)
    WHERE (is_cover = true);

DROP FUNCTION IF EXISTS public.attach_element_media(uuid, uuid, text, integer, boolean);

CREATE OR REPLACE FUNCTION public.attach_element_media(
    p_element_id uuid,
    p_media_id uuid,
    p_max_allowed integer DEFAULT 6,
    p_auto_cover boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_is_existing   BOOLEAN := false;
    v_current_count INT;
    v_is_cover      BOOLEAN := false;
    v_has_cover     BOOLEAN;
    v_post_count    INT;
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

    SELECT is_cover
    INTO v_is_cover
    FROM public.element_media
    WHERE element_id = p_element_id AND media_id = p_media_id;
    v_is_existing := FOUND;

    SELECT count(*) INTO v_current_count
    FROM public.element_media
    WHERE element_id = p_element_id;

    IF NOT v_is_existing THEN
        IF p_max_allowed IS NOT NULL AND v_current_count >= p_max_allowed THEN
            RAISE EXCEPTION 'Maximum % reference images allowed per element. Current: %', p_max_allowed, v_current_count
                USING ERRCODE = '23514', HINT = 'element_media_quota_exceeded';
        END IF;

        IF COALESCE(p_auto_cover, true) THEN
            SELECT EXISTS (
                SELECT 1 FROM public.element_media WHERE element_id = p_element_id AND is_cover = true
            ) INTO v_has_cover;
            v_is_cover := NOT v_has_cover;
        ELSE
            v_is_cover := false;
        END IF;

        INSERT INTO public.element_media (element_id, media_id, is_cover, metadata, created_at)
        VALUES (p_element_id, p_media_id, v_is_cover, '{}'::jsonb, now());

        v_post_count := v_current_count + 1;
    ELSE
        v_post_count := v_current_count;
    END IF;

    RETURN jsonb_build_object(
        'element_id',    p_element_id,
        'media_id',      p_media_id,
        'is_cover',      v_is_cover,
        'current_count', v_post_count,
        'max_allowed',   p_max_allowed,
        'is_existing',   v_is_existing
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.attach_element_media(uuid, uuid, integer, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_element_media(uuid, uuid, integer, boolean) TO service_role;

DROP FUNCTION IF EXISTS public.set_element_primary_media(uuid, uuid);

CREATE OR REPLACE FUNCTION public.set_element_cover_media(
    p_element_id uuid,
    p_media_id uuid
)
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
    SET is_cover = false
    WHERE element_id = p_element_id AND is_cover = true AND media_id <> p_media_id;

    UPDATE public.element_media
    SET is_cover = true
    WHERE element_id = p_element_id AND media_id = p_media_id;

    RETURN jsonb_build_object(
        'element_id', p_element_id,
        'media_id',   p_media_id,
        'is_cover',   true
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.set_element_cover_media(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_element_cover_media(uuid, uuid) TO service_role;

DROP FUNCTION IF EXISTS public.set_element_primary_media_if_none(uuid, uuid);

CREATE OR REPLACE FUNCTION public.set_element_cover_media_if_none(
    p_element_id uuid,
    p_media_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_current_is_cover BOOLEAN;
    v_has_cover        BOOLEAN;
BEGIN
    IF p_element_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_element_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.elements WHERE id = p_element_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Element % not found', p_element_id USING ERRCODE = 'P0002';
    END IF;

    SELECT is_cover
    INTO v_current_is_cover
    FROM public.element_media
    WHERE element_id = p_element_id AND media_id = p_media_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Media % is not associated with element %', p_media_id, p_element_id USING ERRCODE = 'P0002';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.element_media WHERE element_id = p_element_id AND is_cover = true
    ) INTO v_has_cover;

    IF v_has_cover THEN
        RETURN jsonb_build_object(
            'element_id',  p_element_id,
            'media_id',    p_media_id,
            'is_cover',    v_current_is_cover,
            'established', false
        );
    END IF;

    UPDATE public.element_media
    SET is_cover = true
    WHERE element_id = p_element_id AND media_id = p_media_id;

    RETURN jsonb_build_object(
        'element_id',  p_element_id,
        'media_id',    p_media_id,
        'is_cover',    true,
        'established', true
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.set_element_cover_media_if_none(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_element_cover_media_if_none(uuid, uuid) TO service_role;

DROP FUNCTION IF EXISTS public.unlink_element_media_and_reap_orphan(uuid, uuid, text);

CREATE OR REPLACE FUNCTION public.unlink_element_media_and_reap_orphan(
    p_element_id uuid,
    p_media_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_was_cover              BOOLEAN := false;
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

    SELECT COALESCE(bool_or(is_cover), false) INTO v_was_cover
    FROM public.element_media
    WHERE element_id = p_element_id AND media_id = p_media_id;

    DELETE FROM public.element_media
    WHERE element_id = p_element_id AND media_id = p_media_id;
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

    v_reap := public.reap_media_if_orphan(p_media_id);

    RETURN jsonb_build_object(
        'unlinked',        true,
        'is_orphan',       (v_reap->>'is_orphan')::boolean,
        'storage_url',     v_reap->>'storage_url',
        'remaining_links', (v_reap->>'remaining_links')::int,
        'was_cover',       v_was_cover
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
