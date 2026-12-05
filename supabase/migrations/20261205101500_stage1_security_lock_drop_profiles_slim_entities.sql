-- =============================================================================
-- Stage 1 (Candidates 02 + 03):
--   1. Security lock: enable RLS on media & project, fix leaked wallets policy
--      (TO public USING true -> TO service_role), and revoke all PUBLIC/anon/
--      authenticated table privileges across all 15 public tables.
--   2. Drop write-only public.profiles table.
--   3. Slim public.characters (18 -> 9 cols via validated `profile jsonb`; drop
--      title, character_info, archetype, gender, style, traits, keywords,
--      guidelines, status, primary_media_id).
--   4. Slim public.element (drop dual-written primary_media_id).
--   5. Update all 8 character/element media RPCs to stop syncing primary_media_id.
-- =============================================================================

BEGIN;

-- ─── 1. Security Lock (RLS + Policy Fix + Uniform service_role Grants) ────────
ALTER TABLE public.media ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role can manage wallets" ON public.wallets;
CREATE POLICY "Service role can manage wallets"
    ON public.wallets
    AS PERMISSIVE
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE
    public.asset_media,
    public.assets,
    public.character_media,
    public.characters,
    public.credit_packages,
    public.element,
    public.element_media,
    public.failed_wallet_operations,
    public.folders,
    public.media,
    public.profiles,
    public.project,
    public.transactions,
    public.trash,
    public.usage_events,
    public.wallets
FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE
    public.asset_media,
    public.assets,
    public.character_media,
    public.characters,
    public.credit_packages,
    public.element,
    public.element_media,
    public.failed_wallet_operations,
    public.folders,
    public.media,
    public.project,
    public.transactions,
    public.trash,
    public.usage_events,
    public.wallets
TO service_role;

-- ─── 2. Drop Write-Only public.profiles ───────────────────────────────────────
DROP TABLE IF EXISTS public.profiles CASCADE;

-- ─── 3. Slim public.characters (18 -> 9 cols with validated profile jsonb) ────
ALTER TABLE public.characters
    ADD COLUMN IF NOT EXISTS profile jsonb NOT NULL DEFAULT '{}'::jsonb;

UPDATE public.characters
SET profile = jsonb_strip_nulls(
    COALESCE(profile, '{}'::jsonb) ||
    jsonb_build_object(
        'archetype', NULLIF(btrim(archetype), ''),
        'gender',    NULLIF(btrim(gender), ''),
        'style',     CASE WHEN style IS NOT NULL AND btrim(style) <> '' AND style <> 'cinematic' THEN style ELSE NULL END,
        'traits',    CASE WHEN traits IS NOT NULL AND traits <> '{}'::jsonb THEN traits ELSE NULL END,
        'keywords',  CASE WHEN keywords IS NOT NULL AND cardinality(keywords) > 0 THEN to_jsonb(keywords) ELSE NULL END,
        'guidelines',CASE WHEN guidelines IS NOT NULL AND cardinality(guidelines) > 0 THEN to_jsonb(guidelines) ELSE NULL END
    )
);

ALTER TABLE public.characters
    DROP CONSTRAINT IF EXISTS characters_profile_object_check,
    ADD CONSTRAINT characters_profile_object_check CHECK (jsonb_typeof(profile) = 'object');

ALTER TABLE public.characters
    DROP CONSTRAINT IF EXISTS characters_primary_media_id_fkey;
DROP INDEX IF EXISTS public.idx_characters_primary_media_id;

ALTER TABLE public.characters
    DROP COLUMN IF EXISTS title,
    DROP COLUMN IF EXISTS character_info,
    DROP COLUMN IF EXISTS archetype,
    DROP COLUMN IF EXISTS gender,
    DROP COLUMN IF EXISTS style,
    DROP COLUMN IF EXISTS traits,
    DROP COLUMN IF EXISTS keywords,
    DROP COLUMN IF EXISTS guidelines,
    DROP COLUMN IF EXISTS status,
    DROP COLUMN IF EXISTS primary_media_id;

-- ─── 4. Slim public.element (drop dual-written primary_media_id) ───────────────
ALTER TABLE public.element
    DROP CONSTRAINT IF EXISTS element_primary_media_id_fkey;
DROP INDEX IF EXISTS public.idx_element_primary_media_id;

ALTER TABLE public.element
    DROP COLUMN IF EXISTS primary_media_id;

-- ─── 5. Update All 8 Character/Element Media RPCs (Single Primary Truth) ──────

CREATE OR REPLACE FUNCTION public.attach_character_media(
    p_character_id uuid,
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

    SELECT role, is_primary
    INTO v_existing_role, v_is_primary
    FROM public.character_media
    WHERE character_id = p_character_id AND media_id = p_media_id;
    v_is_existing := FOUND;

    SELECT count(*) INTO v_current_count
    FROM public.character_media
    WHERE character_id = p_character_id AND role = p_role;

    IF NOT v_is_existing THEN
        IF p_max_allowed IS NOT NULL AND v_current_count >= p_max_allowed THEN
            RAISE EXCEPTION 'Maximum % reference images allowed per character. Current: %', p_max_allowed, v_current_count
                USING ERRCODE = '23514', HINT = 'character_media_quota_exceeded';
        END IF;

        IF COALESCE(p_auto_primary, true) THEN
            SELECT EXISTS (
                SELECT 1 FROM public.character_media WHERE character_id = p_character_id AND is_primary = true
            ) INTO v_has_primary;
            v_is_primary := NOT v_has_primary;
        ELSE
            v_is_primary := false;
        END IF;

        INSERT INTO public.character_media (character_id, media_id, role, is_primary, metadata, created_at)
        VALUES (p_character_id, p_media_id, p_role, v_is_primary, '{}'::jsonb, now());

        v_effective_role := p_role;
        v_post_count := v_current_count + 1;
    ELSE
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
$function$;
REVOKE ALL ON FUNCTION public.attach_character_media(uuid, uuid, text, integer, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_character_media(uuid, uuid, text, integer, boolean) TO service_role;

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

    PERFORM 1 FROM public.element WHERE id = p_element_id FOR UPDATE;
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

CREATE OR REPLACE FUNCTION public.set_character_primary_media(p_character_id uuid, p_media_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_relation_exists BOOLEAN;
BEGIN
    IF p_character_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_character_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.characters WHERE id = p_character_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Character % not found', p_character_id USING ERRCODE = 'P0002';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.character_media WHERE character_id = p_character_id AND media_id = p_media_id
    ) INTO v_relation_exists;
    IF NOT v_relation_exists THEN
        RAISE EXCEPTION 'Media % is not associated with character %', p_media_id, p_character_id USING ERRCODE = 'P0002';
    END IF;

    UPDATE public.character_media
    SET is_primary = false
    WHERE character_id = p_character_id AND is_primary = true AND media_id <> p_media_id;

    UPDATE public.character_media
    SET is_primary = true
    WHERE character_id = p_character_id AND media_id = p_media_id;

    RETURN jsonb_build_object('character_id', p_character_id, 'media_id', p_media_id, 'is_primary', true);
END;
$function$;
REVOKE ALL ON FUNCTION public.set_character_primary_media(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_character_primary_media(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.set_character_primary_media_if_none(p_character_id uuid, p_media_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_relation_exists BOOLEAN;
    v_has_primary     BOOLEAN;
BEGIN
    IF p_character_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_character_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.characters WHERE id = p_character_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Character % not found', p_character_id USING ERRCODE = 'P0002';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.character_media WHERE character_id = p_character_id AND media_id = p_media_id
    ) INTO v_relation_exists;
    IF NOT v_relation_exists THEN
        RAISE EXCEPTION 'Media % is not associated with character %', p_media_id, p_character_id USING ERRCODE = 'P0002';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.character_media WHERE character_id = p_character_id AND is_primary = true
    ) INTO v_has_primary;

    IF v_has_primary THEN
        RETURN jsonb_build_object('character_id', p_character_id, 'media_id', p_media_id, 'is_primary', false, 'established', false);
    END IF;

    UPDATE public.character_media
    SET is_primary = true
    WHERE character_id = p_character_id AND media_id = p_media_id;

    RETURN jsonb_build_object('character_id', p_character_id, 'media_id', p_media_id, 'is_primary', true, 'established', true);
END;
$function$;
REVOKE ALL ON FUNCTION public.set_character_primary_media_if_none(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_character_primary_media_if_none(uuid, uuid) TO service_role;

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

    PERFORM 1 FROM public.element WHERE id = p_element_id FOR UPDATE;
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

    PERFORM 1 FROM public.element WHERE id = p_element_id FOR UPDATE;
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
    v_media_rec              RECORD;
    v_was_primary            BOOLEAN := false;
    v_remaining_links        INT := 0;
    v_deleted_relation_count INT := 0;
BEGIN
    IF p_character_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_character_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.characters WHERE id = p_character_id FOR UPDATE;

    SELECT id, url INTO v_media_rec FROM public.media WHERE id = p_media_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('unlinked', false, 'is_orphan', false, 'storage_url', null, 'remaining_links', 0, 'reason', 'media_not_found');
    END IF;

    SELECT COALESCE(bool_or(is_primary), false) INTO v_was_primary
    FROM public.character_media
    WHERE character_id = p_character_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);

    DELETE FROM public.character_media
    WHERE character_id = p_character_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);
    GET DIAGNOSTICS v_deleted_relation_count = ROW_COUNT;

    SELECT
        (SELECT count(*) FROM public.asset_media     WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.character_media WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.element_media   WHERE media_id = p_media_id)
    INTO v_remaining_links;

    IF v_deleted_relation_count = 0 THEN
        RETURN jsonb_build_object('unlinked', false, 'is_orphan', false, 'storage_url', null, 'remaining_links', v_remaining_links, 'reason', 'relation_not_found');
    END IF;

    IF v_was_primary THEN
        UPDATE public.character_media SET is_primary = false WHERE character_id = p_character_id AND is_primary = true;
    END IF;

    IF v_remaining_links = 0 THEN
        DELETE FROM public.media WHERE id = p_media_id;
        RETURN jsonb_build_object('unlinked', true, 'is_orphan', true, 'storage_url', v_media_rec.url, 'remaining_links', 0, 'was_primary', v_was_primary);
    ELSE
        RETURN jsonb_build_object('unlinked', true, 'is_orphan', false, 'storage_url', null, 'remaining_links', v_remaining_links, 'was_primary', v_was_primary);
    END IF;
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
    v_media_rec              RECORD;
    v_was_primary            BOOLEAN := false;
    v_remaining_links        INT := 0;
    v_deleted_relation_count INT := 0;
BEGIN
    IF p_element_id IS NULL OR p_media_id IS NULL THEN
        RAISE EXCEPTION 'p_element_id and p_media_id are required' USING ERRCODE = '22004';
    END IF;

    PERFORM 1 FROM public.element WHERE id = p_element_id FOR UPDATE;

    SELECT id, url INTO v_media_rec FROM public.media WHERE id = p_media_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('unlinked', false, 'is_orphan', false, 'storage_url', null, 'remaining_links', 0, 'reason', 'media_not_found');
    END IF;

    SELECT COALESCE(bool_or(is_primary), false) INTO v_was_primary
    FROM public.element_media
    WHERE element_id = p_element_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);

    DELETE FROM public.element_media
    WHERE element_id = p_element_id AND media_id = p_media_id AND (p_role IS NULL OR role = p_role);
    GET DIAGNOSTICS v_deleted_relation_count = ROW_COUNT;

    SELECT
        (SELECT count(*) FROM public.asset_media     WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.character_media WHERE media_id = p_media_id) +
        (SELECT count(*) FROM public.element_media   WHERE media_id = p_media_id)
    INTO v_remaining_links;

    IF v_deleted_relation_count = 0 THEN
        RETURN jsonb_build_object('unlinked', false, 'is_orphan', false, 'storage_url', null, 'remaining_links', v_remaining_links, 'reason', 'relation_not_found');
    END IF;

    IF v_was_primary THEN
        UPDATE public.element_media SET is_primary = false WHERE element_id = p_element_id AND is_primary = true;
    END IF;

    IF v_remaining_links = 0 THEN
        DELETE FROM public.media WHERE id = p_media_id;
        RETURN jsonb_build_object('unlinked', true, 'is_orphan', true, 'storage_url', v_media_rec.url, 'remaining_links', 0, 'was_primary', v_was_primary);
    ELSE
        RETURN jsonb_build_object('unlinked', true, 'is_orphan', false, 'storage_url', null, 'remaining_links', v_remaining_links, 'was_primary', v_was_primary);
    END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_element_media_and_reap_orphan(uuid, uuid, text) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
