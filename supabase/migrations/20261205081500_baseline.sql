-- =============================================================================
-- Canonical Live Supabase Schema Baseline (`public` schema)
-- Exported directly from linked Supabase project `labsArt` (Postgres 17.6)
-- Includes: 16 active tables, enums, constraints, indexes, RLS, grants,
--           25 live RPCs/functions, and triggers. Dead V2 tables dropped.
-- =============================================================================

-- ─── 1. Custom Enums ────────────────────────────────────────────────────────
CREATE TYPE public.transaction_status AS ENUM ('PENDING', 'COMPLETED', 'FAILED');
CREATE TYPE public.transaction_type AS ENUM ('DEBIT', 'CREDIT');

-- ─── 2. Tables (16 Active Domain & Billing Tables) ──────────────────────────
CREATE TABLE public.asset_media (
    asset_id uuid NOT NULL,
    media_id uuid NOT NULL,
    role text DEFAULT 'output'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    is_primary boolean DEFAULT false NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    version_number integer NOT NULL,
    parent_media_id uuid,
    CONSTRAINT asset_media_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object'::text),
    CONSTRAINT asset_media_parent_no_self_ref_check CHECK (parent_media_id IS NULL OR parent_media_id <> media_id),
    CONSTRAINT asset_media_role_check CHECK (role = ANY (ARRAY['original'::text, 'output'::text, 'edit'::text])),
    CONSTRAINT asset_media_version_number_check CHECK (version_number >= 1),
    CONSTRAINT asset_media_pkey PRIMARY KEY (id),
    CONSTRAINT asset_media_asset_media_uq UNIQUE (asset_id, media_id),
    CONSTRAINT asset_media_asset_version_uq UNIQUE (asset_id, version_number)
);

CREATE TABLE public.assets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    display_name text NOT NULL,
    create_time timestamp with time zone DEFAULT now() NOT NULL,
    favorited boolean DEFAULT false,
    folder_id uuid,
    user_id uuid,
    source_type text DEFAULT 'generation'::text NOT NULL,
    source_asset_id uuid,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT assets_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object'::text),
    CONSTRAINT assets_source_asset_no_self_ref_check CHECK (source_asset_id IS NULL OR source_asset_id <> id),
    CONSTRAINT assets_source_type_check CHECK (source_type = ANY (ARRAY['upload'::text, 'generation'::text])),
    CONSTRAINT assets_pkey PRIMARY KEY (id)
);

CREATE TABLE public.character_media (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    character_id uuid NOT NULL,
    media_id uuid NOT NULL,
    role text DEFAULT 'detail'::text NOT NULL,
    is_primary boolean DEFAULT false NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT character_media_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object'::text),
    CONSTRAINT character_media_role_check CHECK (role = ANY (ARRAY['sheet'::text, 'detail'::text, 'avatar'::text, 'turnaround'::text, 'reference'::text])),
    CONSTRAINT character_media_pkey PRIMARY KEY (id),
    CONSTRAINT character_media_character_media_uq UNIQUE (character_id, media_id)
);

CREATE TABLE public.characters (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    project_id uuid,
    name character varying(255) NOT NULL,
    title character varying(255),
    description text,
    archetype character varying(100),
    gender character varying(50),
    style character varying(100) DEFAULT 'cinematic'::character varying,
    traits jsonb DEFAULT '{}'::jsonb,
    keywords text[] DEFAULT '{}'::text[],
    guidelines text[] DEFAULT '{}'::text[],
    is_favorited boolean DEFAULT false,
    status character varying(50) DEFAULT 'ready'::character varying,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    character_info text,
    primary_media_id uuid,
    CONSTRAINT characters_pkey PRIMARY KEY (id)
);

CREATE TABLE public.credit_packages (
    id text NOT NULL,
    label text NOT NULL,
    credits integer NOT NULL,
    price numeric(10,2) NOT NULL,
    currency text DEFAULT 'USD'::text NOT NULL,
    yearly_price numeric(10,2),
    variant_id text,
    checkout_url text,
    popular boolean DEFAULT false,
    is_trial boolean DEFAULT false,
    is_active boolean DEFAULT true,
    sort_order integer DEFAULT 0,
    description text,
    features jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    plan_type text,
    CONSTRAINT credit_packages_plan_type_check CHECK (plan_type = ANY (ARRAY['subscription'::text, 'one-time'::text])),
    CONSTRAINT credit_packages_pkey PRIMARY KEY (id)
);

CREATE TABLE public.element (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    create_time timestamp with time zone DEFAULT now(),
    element_type text DEFAULT 'object'::text,
    guidelines text DEFAULT ''::text NOT NULL,
    user_id uuid NOT NULL,
    project_id uuid NOT NULL,
    is_favorited boolean DEFAULT false NOT NULL,
    primary_media_id uuid,
    CONSTRAINT element_pkey PRIMARY KEY (id)
);

CREATE TABLE public.element_media (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    element_id uuid NOT NULL,
    media_id uuid NOT NULL,
    role text DEFAULT 'detail'::text NOT NULL,
    is_primary boolean DEFAULT false NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT element_media_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object'::text),
    CONSTRAINT element_media_role_check CHECK (role = ANY (ARRAY['detail'::text, 'reference'::text, 'sheet'::text])),
    CONSTRAINT element_media_pkey PRIMARY KEY (id),
    CONSTRAINT element_media_element_media_uq UNIQUE (element_id, media_id)
);

CREATE TABLE public.failed_wallet_operations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    operation_type text NOT NULL,
    reference_id text NOT NULL,
    wallet_id uuid,
    user_id uuid NOT NULL,
    amount numeric,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    failure_reason text,
    retry_count integer DEFAULT 0 NOT NULL,
    max_retries integer DEFAULT 5 NOT NULL,
    status text DEFAULT 'PENDING'::text NOT NULL,
    next_retry_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT failed_wallet_operations_operation_type_check CHECK (operation_type = ANY (ARRAY['COMMIT'::text, 'ROLLBACK'::text, 'CREDIT'::text, 'DEBIT'::text])),
    CONSTRAINT failed_wallet_operations_status_check CHECK (status = ANY (ARRAY['PENDING'::text, 'COMPLETED'::text, 'ABANDONED'::text])),
    CONSTRAINT failed_wallet_operations_pkey PRIMARY KEY (id)
);

CREATE TABLE public.folders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    user_id uuid NOT NULL,
    parent_id uuid,
    name text NOT NULL,
    position integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    color text,
    description text,
    CONSTRAINT folders_pkey PRIMARY KEY (id),
    CONSTRAINT folders_project_folder_uq UNIQUE (id, project_id)
);

CREATE TABLE public.media (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    step_id text NOT NULL,
    url text,
    create_time timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'processing'::text,
    error_message text,
    generation_config jsonb,
    media_type text DEFAULT 'image'::text NOT NULL,
    mime_type text,
    file_size bigint,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT media_file_size_check CHECK (file_size IS NULL OR file_size >= 0),
    CONSTRAINT media_media_type_check CHECK (media_type = ANY (ARRAY['image'::text, 'video'::text, 'audio'::text])),
    CONSTRAINT media_metadata_dimensions_check CHECK ((NOT metadata ? 'width'::text OR NULLIF(metadata ->> 'width'::text, ''::text) IS NULL OR ((metadata ->> 'width'::text)::numeric) > 0::numeric) AND (NOT metadata ? 'height'::text OR NULLIF(metadata ->> 'height'::text, ''::text) IS NULL OR ((metadata ->> 'height'::text)::numeric) > 0::numeric)),
    CONSTRAINT media_metadata_object_check CHECK (jsonb_typeof(metadata) = 'object'::text),
    CONSTRAINT media_pkey PRIMARY KEY (id)
);

CREATE TABLE public.profiles (
    id uuid NOT NULL,
    email text,
    full_name text,
    avatar_url text,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT profiles_pkey PRIMARY KEY (id)
);

CREATE TABLE public.project (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_name text NOT NULL,
    create_time timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid,
    CONSTRAINT project_pkey PRIMARY KEY (id)
);

CREATE TABLE public.transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    wallet_id uuid NOT NULL,
    amount numeric(15,2) NOT NULL,
    type transaction_type NOT NULL,
    status transaction_status DEFAULT 'PENDING'::transaction_status,
    reference_id character varying(255) NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT transactions_pkey PRIMARY KEY (id),
    CONSTRAINT transactions_reference_id_key UNIQUE (reference_id)
);

CREATE TABLE public.trash (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    asset_id uuid NOT NULL,
    user_id uuid NOT NULL,
    deleted_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_by uuid,
    CONSTRAINT trash_pkey PRIMARY KEY (id),
    CONSTRAINT trash_asset_id_key UNIQUE (asset_id)
);

CREATE TABLE public.usage_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    reference_id text NOT NULL,
    kind text DEFAULT 'free_model_usage'::text NOT NULL,
    status text DEFAULT 'ACTIVE'::text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT usage_events_status_check CHECK (status = ANY (ARRAY['ACTIVE'::text, 'COMPLETED'::text, 'RELEASED'::text])),
    CONSTRAINT usage_events_pkey PRIMARY KEY (id),
    CONSTRAINT usage_events_reference_id_key UNIQUE (reference_id)
);

CREATE TABLE public.wallets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    balance numeric(15,2) DEFAULT 0.00,
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT wallets_balance_check CHECK (balance >= 0::numeric),
    CONSTRAINT wallets_pkey PRIMARY KEY (id),
    CONSTRAINT wallets_user_id_key UNIQUE (user_id)
);

-- ─── 3. Foreign Keys ────────────────────────────────────────────────────────
ALTER TABLE ONLY public.asset_media ADD CONSTRAINT asset_media_asset_id_fkey FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.asset_media ADD CONSTRAINT asset_media_media_id_fkey FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.asset_media ADD CONSTRAINT asset_media_parent_media_id_fkey FOREIGN KEY (parent_media_id) REFERENCES media(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.assets ADD CONSTRAINT assets_folder_same_project_fk FOREIGN KEY (folder_id, project_id) REFERENCES folders(id, project_id);
ALTER TABLE ONLY public.assets ADD CONSTRAINT assets_project_id_fkey FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.assets ADD CONSTRAINT assets_source_asset_id_fkey FOREIGN KEY (source_asset_id) REFERENCES assets(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.character_media ADD CONSTRAINT character_media_character_id_fkey FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.character_media ADD CONSTRAINT character_media_media_id_fkey FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.characters ADD CONSTRAINT characters_primary_media_id_fkey FOREIGN KEY (primary_media_id) REFERENCES media(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.characters ADD CONSTRAINT characters_project_id_fkey FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.characters ADD CONSTRAINT characters_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.element ADD CONSTRAINT element_primary_media_id_fkey FOREIGN KEY (primary_media_id) REFERENCES media(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.element ADD CONSTRAINT element_project_id_fkey FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.element ADD CONSTRAINT element_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.element_media ADD CONSTRAINT element_media_element_id_fkey FOREIGN KEY (element_id) REFERENCES element(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.element_media ADD CONSTRAINT element_media_media_id_fkey FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.failed_wallet_operations ADD CONSTRAINT failed_wallet_operations_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.folders ADD CONSTRAINT folders_parent_same_project_fk FOREIGN KEY (parent_id, project_id) REFERENCES folders(id, project_id);
ALTER TABLE ONLY public.folders ADD CONSTRAINT folders_project_id_fkey FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.media ADD CONSTRAINT media_project_id_fkey FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.profiles ADD CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.transactions ADD CONSTRAINT transactions_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.trash ADD CONSTRAINT trash_asset_id_fkey FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.trash ADD CONSTRAINT trash_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.usage_events ADD CONSTRAINT usage_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.wallets ADD CONSTRAINT fk_wallets_user FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

-- ─── 4. Secondary & Partial Unique Indexes ──────────────────────────────────
CREATE INDEX idx_asset_media_asset_created ON public.asset_media USING btree (asset_id, created_at);
CREATE INDEX idx_asset_media_media_id ON public.asset_media USING btree (media_id);
CREATE INDEX idx_asset_media_parent_media_id ON public.asset_media USING btree (parent_media_id) WHERE (parent_media_id IS NOT NULL);
CREATE INDEX idx_asset_media_role ON public.asset_media USING btree (role);
CREATE UNIQUE INDEX idx_asset_media_single_primary ON public.asset_media USING btree (asset_id) WHERE (is_primary = true);
CREATE INDEX idx_assets_project ON public.assets USING btree (project_id);
CREATE INDEX idx_assets_project_folder ON public.assets USING btree (project_id, folder_id, create_time DESC);
CREATE INDEX idx_assets_source_asset_id ON public.assets USING btree (source_asset_id) WHERE (source_asset_id IS NOT NULL);
CREATE INDEX idx_assets_user_id ON public.assets USING btree (user_id) WHERE (user_id IS NOT NULL);
CREATE INDEX idx_character_media_character_created ON public.character_media USING btree (character_id, created_at);
CREATE INDEX idx_character_media_media_id ON public.character_media USING btree (media_id);
CREATE UNIQUE INDEX idx_character_media_single_primary ON public.character_media USING btree (character_id) WHERE (is_primary = true);
CREATE INDEX idx_characters_primary_media_id ON public.characters USING btree (primary_media_id) WHERE (primary_media_id IS NOT NULL);
CREATE INDEX idx_characters_project_id ON public.characters USING btree (project_id);
CREATE INDEX idx_characters_user_id ON public.characters USING btree (user_id);
CREATE INDEX idx_element_primary_media_id ON public.element USING btree (primary_media_id) WHERE (primary_media_id IS NOT NULL);
CREATE INDEX idx_element_project_create_time ON public.element USING btree (project_id, create_time DESC);
CREATE INDEX idx_element_project_id ON public.element USING btree (project_id);
CREATE INDEX idx_element_user_id ON public.element USING btree (user_id);
CREATE INDEX idx_element_media_element_created ON public.element_media USING btree (element_id, created_at);
CREATE INDEX idx_element_media_media_id ON public.element_media USING btree (media_id);
CREATE UNIQUE INDEX idx_element_media_single_primary ON public.element_media USING btree (element_id) WHERE (is_primary = true);
CREATE INDEX idx_failed_wallet_operations_reference_op ON public.failed_wallet_operations USING btree (reference_id, operation_type);
CREATE INDEX idx_failed_wallet_operations_status_next_retry ON public.failed_wallet_operations USING btree (status, next_retry_at);
CREATE INDEX folders_project_parent_idx ON public.folders USING btree (project_id, parent_id, "position");
CREATE UNIQUE INDEX folders_sibling_name_uq ON public.folders USING btree (project_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));
CREATE INDEX idx_media_generation_config_model ON public.media USING btree (((generation_config ->> 'model'::text))) WHERE (generation_config IS NOT NULL);
CREATE INDEX idx_media_project ON public.media USING btree (project_id);
CREATE INDEX idx_media_project_media_type ON public.media USING btree (project_id, media_type);
CREATE INDEX idx_transactions_reference_id ON public.transactions USING btree (reference_id);
CREATE INDEX idx_transactions_status_expires ON public.transactions USING btree (status, expires_at);
CREATE INDEX idx_transactions_wallet_id ON public.transactions USING btree (wallet_id);
CREATE INDEX idx_trash_user_id ON public.trash USING btree (user_id);
CREATE INDEX idx_usage_events_created_at ON public.usage_events USING btree (created_at DESC);
CREATE INDEX idx_usage_events_reference_id ON public.usage_events USING btree (reference_id);
CREATE INDEX idx_usage_events_status ON public.usage_events USING btree (status);
CREATE INDEX idx_usage_events_user_id ON public.usage_events USING btree (user_id);

-- ─── 5. Row Level Security, Policies & Service-Role Grants ──────────────────
ALTER TABLE public.asset_media ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.asset_media FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.asset_media TO service_role;
ALTER TABLE public.assets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.assets FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.assets TO service_role;
ALTER TABLE public.character_media ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.character_media FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.character_media TO service_role;
ALTER TABLE public.characters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.characters FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.characters TO service_role;
ALTER TABLE public.credit_packages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.credit_packages FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.credit_packages TO service_role;
ALTER TABLE public.element ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.element FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.element TO service_role;
ALTER TABLE public.element_media ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.element_media FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.element_media TO service_role;
ALTER TABLE public.failed_wallet_operations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.failed_wallet_operations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.failed_wallet_operations TO service_role;
ALTER TABLE public.folders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.folders FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.folders TO service_role;
REVOKE ALL ON TABLE public.media FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.media TO service_role;
REVOKE ALL ON TABLE public.profiles FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.profiles TO service_role;
REVOKE ALL ON TABLE public.project FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.project TO service_role;
ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.transactions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.transactions TO service_role;
ALTER TABLE public.trash ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.trash FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.trash TO service_role;
ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.usage_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.usage_events TO service_role;
ALTER TABLE public.wallets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.wallets FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.wallets TO service_role;

CREATE POLICY Public read active packages ON public.credit_packages AS PERMISSIVE FOR SELECT TO public USING ((is_active = true));
CREATE POLICY Service role can manage failed wallet operations ON public.failed_wallet_operations AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY folders_owner ON public.folders AS PERMISSIVE FOR ALL TO public USING ((user_id = auth.uid()));
CREATE POLICY Service role can manage transactions ON public.transactions AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY Users can view their own transactions ON public.transactions AS PERMISSIVE FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM wallets w
  WHERE ((w.id = transactions.wallet_id) AND (w.user_id = auth.uid())))));
CREATE POLICY usage_events_select_own ON public.usage_events AS PERMISSIVE FOR SELECT TO public USING ((auth.uid() = user_id));
CREATE POLICY Service role can manage wallets ON public.wallets AS PERMISSIVE FOR ALL TO public USING (true) WITH CHECK (true);
CREATE POLICY Users can view their own wallet ON public.wallets AS PERMISSIVE FOR SELECT TO public USING ((auth.uid() = user_id));

-- ─── 6. Functions & RPCs (Rule R6 Hardened) ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.attach_asset_media(p_asset_id uuid, p_media_id uuid, p_role text DEFAULT 'output'::text, p_parent_media_id uuid DEFAULT NULL::uuid, p_set_primary boolean DEFAULT true, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;
REVOKE ALL ON FUNCTION public.attach_asset_media(p_asset_id uuid, p_media_id uuid, p_role text, p_parent_media_id uuid, p_set_primary boolean, p_metadata jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_asset_media(p_asset_id uuid, p_media_id uuid, p_role text, p_parent_media_id uuid, p_set_primary boolean, p_metadata jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.attach_character_media(p_character_id uuid, p_media_id uuid, p_role text DEFAULT 'detail'::text, p_max_allowed integer DEFAULT NULL::integer, p_auto_primary boolean DEFAULT true)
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
$function$;
REVOKE ALL ON FUNCTION public.attach_character_media(p_character_id uuid, p_media_id uuid, p_role text, p_max_allowed integer, p_auto_primary boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_character_media(p_character_id uuid, p_media_id uuid, p_role text, p_max_allowed integer, p_auto_primary boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.attach_element_media(p_element_id uuid, p_media_id uuid, p_role text DEFAULT 'detail'::text, p_max_allowed integer DEFAULT NULL::integer, p_auto_primary boolean DEFAULT true)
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
$function$;
REVOKE ALL ON FUNCTION public.attach_element_media(p_element_id uuid, p_media_id uuid, p_role text, p_max_allowed integer, p_auto_primary boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_element_media(p_element_id uuid, p_media_id uuid, p_role text, p_max_allowed integer, p_auto_primary boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.commit_transaction(p_reference_id text, p_extra_metadata jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_transaction record;
BEGIN
    SELECT * INTO v_transaction
    FROM public.transactions
    WHERE reference_id = p_reference_id
    FOR UPDATE;

    IF v_transaction IS NULL THEN
        RAISE EXCEPTION 'Transaction % not found', p_reference_id;
    END IF;

    IF v_transaction.status != 'PENDING' THEN
        RAISE EXCEPTION 'Transaction is not PENDING (current status: %)', v_transaction.status;
    END IF;

    UPDATE public.transactions
    SET status = 'COMPLETED',
        metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_extra_metadata, '{}'::jsonb),
        updated_at = now()
    WHERE id = v_transaction.id
    RETURNING * INTO v_transaction;

    RETURN row_to_json(v_transaction)::jsonb;
END;
$function$;
REVOKE ALL ON FUNCTION public.commit_transaction(p_reference_id text, p_extra_metadata jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_transaction(p_reference_id text, p_extra_metadata jsonb) TO service_role;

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
$function$;
REVOKE ALL ON FUNCTION public.create_asset_placeholder_atomic(p_project_id uuid, p_user_id uuid, p_display_name text, p_source_type text, p_folder_id uuid, p_step_id text, p_width integer, p_height integer, p_role text, p_generation_config jsonb, p_asset_id uuid, p_media_id uuid, p_media_type text, p_metadata jsonb, p_source_asset_id uuid, p_asset_metadata jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_asset_placeholder_atomic(p_project_id uuid, p_user_id uuid, p_display_name text, p_source_type text, p_folder_id uuid, p_step_id text, p_width integer, p_height integer, p_role text, p_generation_config jsonb, p_asset_id uuid, p_media_id uuid, p_media_type text, p_metadata jsonb, p_source_asset_id uuid, p_asset_metadata jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.credit_wallet(p_wallet_id uuid, p_amount numeric, p_reference_id text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_rows_updated integer;
    v_transaction  record;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Credit amount must be positive (got %)', p_amount;
    END IF;

    -- 1. Check duplicate reference_id
    IF EXISTS (SELECT 1 FROM public.transactions WHERE reference_id = p_reference_id) THEN
        RAISE EXCEPTION 'Transaction % already exists', p_reference_id USING ERRCODE = '23505';
    END IF;

    -- 2. Atomically credit wallet balance
    UPDATE public.wallets
    SET balance = balance + p_amount,
        updated_at = now()
    WHERE id = p_wallet_id;

    GET DIAGNOSTICS v_rows_updated = ROW_COUNT;
    IF v_rows_updated != 1 THEN
        RAISE EXCEPTION 'Wallet % not found', p_wallet_id;
    END IF;

    -- 3. Insert completed CREDIT transaction (expires_at is NULL for credits)
    INSERT INTO public.transactions (
        wallet_id, amount, type, status, reference_id, metadata, expires_at
    ) VALUES (
        p_wallet_id, p_amount, 'CREDIT', 'COMPLETED', p_reference_id, COALESCE(p_metadata, '{}'::jsonb), NULL
    ) RETURNING * INTO v_transaction;

    RETURN row_to_json(v_transaction)::jsonb;
END;
$function$;
REVOKE ALL ON FUNCTION public.credit_wallet(p_wallet_id uuid, p_amount numeric, p_reference_id text, p_metadata jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_wallet(p_wallet_id uuid, p_amount numeric, p_reference_id text, p_metadata jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.expire_stale_holds(p_batch_size integer DEFAULT 100)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_tx record;
    v_rows_updated integer;
    v_batch_limit integer;
    v_expired_records jsonb := '[]'::jsonb;
BEGIN
    -- Bound batch limit to prevent statement timeouts or oversized PostgREST payloads
    v_batch_limit := COALESCE(p_batch_size, 100);
    IF v_batch_limit <= 0 THEN
        v_batch_limit := 100;
    ELSIF v_batch_limit > 1000 THEN
        v_batch_limit := 1000;
    END IF;

    -- Lock and claim expired PENDING DEBIT holds in deterministic order to prevent deadlocks.
    -- Filtering strictly by type = 'DEBIT' ensures pending top-ups or credits are never accidentally refunded.
    -- Quarantined holds (quarantined = true) and holds currently under retry backoff are skipped
    -- so that repeatedly failing rows cannot starve valid holds sorting later.
    -- SKIP LOCKED prevents concurrent reaper workers from blocking each other or double-claiming.
    FOR v_tx IN
        SELECT * FROM public.transactions
        WHERE type = 'DEBIT'
          AND status = 'PENDING'
          AND expires_at IS NOT NULL
          AND expires_at < now()
          AND (metadata->>'quarantined' IS NULL OR (metadata->>'quarantined') != 'true')
          AND (
              public.try_cast_timestamptz(metadata->>'sweep_retry_after') IS NULL
              OR public.try_cast_timestamptz(metadata->>'sweep_retry_after') <= now()
          )
        ORDER BY wallet_id ASC, id ASC
        LIMIT v_batch_limit
        FOR UPDATE SKIP LOCKED
    LOOP
        -- Per-row subtransaction: isolates each hold to prevent a single malformed row from poisoning the whole batch
        BEGIN
            -- 1. Refund the wallet balance atomically
            UPDATE public.wallets
            SET balance = balance + v_tx.amount,
                updated_at = now()
            WHERE id = v_tx.wallet_id;

            -- Verify that exactly one wallet row was updated
            GET DIAGNOSTICS v_rows_updated = ROW_COUNT;
            IF v_rows_updated != 1 THEN
                RAISE EXCEPTION 'Failed to refund wallet % for transaction %: affected % rows',
                    v_tx.wallet_id, v_tx.id, v_rows_updated;
            END IF;

            -- 2. Transition transaction status to FAILED (only when refund has strictly succeeded)
            UPDATE public.transactions
            SET status = 'FAILED',
                updated_at = now()
            WHERE id = v_tx.id
            RETURNING * INTO v_tx;

            GET DIAGNOSTICS v_rows_updated = ROW_COUNT;
            IF v_rows_updated != 1 THEN
                RAISE EXCEPTION 'Failed to update status to FAILED for transaction %: affected % rows',
                    v_tx.id, v_rows_updated;
            END IF;

            -- 3. Accumulate minimal required fields into result array
            v_expired_records := v_expired_records || jsonb_build_array(
                jsonb_build_object(
                    'id', v_tx.id,
                    'reference_id', v_tx.reference_id,
                    'wallet_id', v_tx.wallet_id,
                    'amount', v_tx.amount,
                    'status', v_tx.status,
                    'metadata', v_tx.metadata
                )
            );
        EXCEPTION
            WHEN OTHERS THEN
                -- The refund subtransaction rolled back.
                -- Subtransaction isolation preserves wallet funds: transaction status remains PENDING.
                -- We now record error metadata, increment attempt counter, and apply retry backoff / quarantine
                -- to prevent this failing record from starving valid records on subsequent sweeps.
                -- If the hold arrived with malformed retry metadata, record the original invalid value for observability.
                DECLARE
                    v_err text := SQLERRM;
                    v_raw_attempts text := v_tx.metadata->>'sweep_attempts';
                    v_prev_attempts integer;
                    v_attempts integer;
                    v_max_attempts constant integer := 3;
                    v_is_quarantined boolean;
                    v_next_retry timestamptz;
                    v_failure_meta jsonb;
                BEGIN
                    -- Safely parse previous attempts without 32-bit integer overflow risk
                    v_prev_attempts := public.parse_sweep_attempts(v_raw_attempts);

                    IF v_prev_attempts >= (v_max_attempts - 1) THEN
                        v_attempts := v_max_attempts;
                        v_is_quarantined := true;
                        v_next_retry := NULL;
                    ELSE
                        v_attempts := v_prev_attempts + 1;
                        v_is_quarantined := false;
                        v_next_retry := now() + (v_attempts * 60 || ' seconds')::interval;
                    END IF;

                    v_failure_meta := jsonb_build_object(
                        'last_sweep_error', v_err,
                        'last_sweep_attempt_at', now(),
                        'sweep_attempts', v_attempts,
                        'sweep_retry_after', v_next_retry,
                        'quarantined', v_is_quarantined,
                        'quarantine_reason', CASE WHEN v_is_quarantined THEN v_err ELSE NULL END,
                        'quarantined_at', CASE WHEN v_is_quarantined THEN now() ELSE NULL END
                    );

                    -- Check if transaction arrived with malformed retry metadata
                    IF v_tx.metadata->>'sweep_retry_after' IS NOT NULL 
                       AND public.try_cast_timestamptz(v_tx.metadata->>'sweep_retry_after') IS NULL THEN
                        v_failure_meta := v_failure_meta || jsonb_build_object(
                            'malformed_retry_after_received', v_tx.metadata->>'sweep_retry_after'
                        );
                    END IF;

                    -- Check if transaction arrived with non-numeric or oversized sweep_attempts using pure string checks
                    IF v_raw_attempts IS NOT NULL AND TRIM(v_raw_attempts) != '' THEN
                        DECLARE
                            v_raw_trim text := TRIM(v_raw_attempts);
                            v_raw_norm text;
                            v_raw_len integer;
                            v_is_malformed boolean := false;
                        BEGIN
                            IF NOT (v_raw_trim ~ '^\d+$') THEN
                                v_is_malformed := true;
                            ELSE
                                v_raw_norm := LTRIM(v_raw_trim, '0');
                                v_raw_len := length(v_raw_norm);
                                IF v_raw_len > 10 OR (v_raw_len = 10 AND v_raw_norm > '2147483647') THEN
                                    v_is_malformed := true;
                                END IF;
                            END IF;

                            IF v_is_malformed THEN
                                v_failure_meta := v_failure_meta || jsonb_build_object(
                                    'malformed_attempts_received',
                                    CASE 
                                        WHEN length(v_raw_attempts) > 100 
                                        THEN SUBSTRING(v_raw_attempts FROM 1 FOR 97) || '...'
                                        ELSE v_raw_attempts 
                                    END
                                );
                            END IF;
                        END;
                    END IF;

                    UPDATE public.transactions
                    SET metadata = COALESCE(metadata, '{}'::jsonb) || v_failure_meta,
                        updated_at = now()
                    WHERE id = v_tx.id;

                    RAISE WARNING 'expire_stale_holds: hold % (wallet %) attempt % failed: % (quarantined: %)',
                        v_tx.id, v_tx.wallet_id, v_attempts, v_err, v_is_quarantined;
                EXCEPTION
                    WHEN OTHERS THEN
                        RAISE WARNING 'expire_stale_holds: could not update failure metadata for %: %',
                            v_tx.id, SQLERRM;
                END;
        END;
    END LOOP;

    RETURN v_expired_records;
END;
$function$;
REVOKE ALL ON FUNCTION public.expire_stale_holds(p_batch_size integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_stale_holds(p_batch_size integer) TO service_role;

CREATE OR REPLACE FUNCTION public.extend_hold(p_reference_id text, p_additional_seconds integer DEFAULT 300)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_transaction record;
    v_seconds integer;
BEGIN
    -- 1. Input validation
    IF p_reference_id IS NULL OR TRIM(p_reference_id) = '' THEN
        RAISE EXCEPTION 'p_reference_id cannot be null or empty';
    END IF;

    v_seconds := COALESCE(p_additional_seconds, 300);
    IF v_seconds <= 0 THEN
        RAISE EXCEPTION 'p_additional_seconds must be a positive integer';
    END IF;

    IF v_seconds > 3600 THEN
        RAISE EXCEPTION 'p_additional_seconds cannot exceed 3600 seconds (1 hour)';
    END IF;

    -- 2. Lock the transaction row with STRICT to guarantee unambiguous single-row match
    BEGIN
        SELECT * INTO STRICT v_transaction 
        FROM public.transactions 
        WHERE reference_id = p_reference_id 
        FOR UPDATE;
    EXCEPTION
        WHEN NO_DATA_FOUND THEN
            RAISE EXCEPTION 'Transaction % not found', p_reference_id;
        WHEN TOO_MANY_ROWS THEN
            RAISE EXCEPTION 'Ambiguous transaction match: multiple records found for reference_id %', p_reference_id;
    END;

    -- 3. Assert transaction is a DEBIT hold
    IF v_transaction.type != 'DEBIT' THEN
        RAISE EXCEPTION 'Cannot extend transaction % with type % (expected DEBIT)', p_reference_id, v_transaction.type;
    END IF;

    -- 4. Assert transaction is still PENDING
    IF v_transaction.status != 'PENDING' THEN
        RAISE EXCEPTION 'Cannot extend transaction with status %', v_transaction.status;
    END IF;

    -- 5. Reject quarantined transactions
    IF (v_transaction.metadata->>'quarantined') = 'true' THEN
        RAISE EXCEPTION 'Cannot extend quarantined transaction %', p_reference_id;
    END IF;

    -- 6. Explicitly assert expires_at nullability and boundary: reject already-expired holds
    IF v_transaction.expires_at IS NULL THEN
        RAISE EXCEPTION 'Transaction % has null expires_at', p_reference_id;
    END IF;

    IF v_transaction.expires_at <= now() THEN
        RAISE EXCEPTION 'Cannot extend expired transaction % (expired at %)', p_reference_id, v_transaction.expires_at;
    END IF;

    -- 7. Atomically extend expires_at from existing unexpired expires_at
    UPDATE public.transactions
    SET expires_at = v_transaction.expires_at + (v_seconds || ' seconds')::interval,
        updated_at = now()
    WHERE id = v_transaction.id
    RETURNING * INTO v_transaction;

    -- 8. Post-update invariant check: ensure function cannot return success without a valid future expiry
    IF v_transaction.expires_at IS NULL OR v_transaction.expires_at <= now() THEN
        RAISE EXCEPTION 'Failed to extend transaction %: invalid resultant expiry %', p_reference_id, v_transaction.expires_at;
    END IF;

    -- 9. Return only required backend fields (no internal leakage)
    RETURN jsonb_build_object(
        'id', v_transaction.id,
        'reference_id', v_transaction.reference_id,
        'wallet_id', v_transaction.wallet_id,
        'amount', v_transaction.amount,
        'status', v_transaction.status,
        'expires_at', v_transaction.expires_at,
        'updated_at', v_transaction.updated_at
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.extend_hold(p_reference_id text, p_additional_seconds integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.extend_hold(p_reference_id text, p_additional_seconds integer) TO service_role;

CREATE OR REPLACE FUNCTION public.hold_credits(p_wallet_id uuid, p_amount numeric, p_reference_id text, p_metadata jsonb, p_expires_at timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_balance     numeric;
    v_transaction record;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Hold amount must be positive (got %)', p_amount;
    END IF;

    -- 1. Check if transaction already exists
    IF EXISTS (SELECT 1 FROM public.transactions WHERE reference_id = p_reference_id) THEN
        RAISE EXCEPTION 'Transaction % already exists', p_reference_id USING ERRCODE = '23505';
    END IF;

    -- 2. Lock the wallet row and get balance
    SELECT balance INTO v_balance FROM public.wallets WHERE id = p_wallet_id FOR UPDATE;

    IF v_balance IS NULL THEN
        RAISE EXCEPTION 'Wallet % not found', p_wallet_id;
    END IF;

    IF v_balance < p_amount THEN
        RAISE EXCEPTION 'Insufficient funds: need %, have %', p_amount, v_balance;
    END IF;

    -- 3. Deduct balance
    UPDATE public.wallets
    SET balance = balance - p_amount,
        updated_at = now()
    WHERE id = p_wallet_id;

    -- 4. Create pending DEBIT transaction
    INSERT INTO public.transactions (
        wallet_id, amount, type, status, reference_id, metadata, expires_at
    ) VALUES (
        p_wallet_id,
        p_amount,
        'DEBIT',
        'PENDING',
        p_reference_id,
        COALESCE(p_metadata, '{}'::jsonb),
        COALESCE(p_expires_at, now() + interval '10 minutes')
    ) RETURNING * INTO v_transaction;

    RETURN row_to_json(v_transaction)::jsonb;
END;
$function$;
REVOKE ALL ON FUNCTION public.hold_credits(p_wallet_id uuid, p_amount numeric, p_reference_id text, p_metadata jsonb, p_expires_at timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hold_credits(p_wallet_id uuid, p_amount numeric, p_reference_id text, p_metadata jsonb, p_expires_at timestamp with time zone) TO service_role;

CREATE OR REPLACE FUNCTION public.hold_credits_for_user(p_user_id uuid, p_amount numeric, p_reference_id text, p_metadata jsonb DEFAULT '{}'::jsonb, p_expires_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_wallet_id   uuid;
    v_balance     numeric;
    v_transaction record;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Hold amount must be positive (got %)', p_amount;
    END IF;

    -- 1. Check duplicate reference_id
    IF EXISTS (SELECT 1 FROM public.transactions WHERE reference_id = p_reference_id) THEN
        RAISE EXCEPTION 'Transaction % already exists', p_reference_id USING ERRCODE = '23505';
    END IF;

    -- 2. Resolve and lock wallet row by user_id in a single DB round-trip
    SELECT id, balance INTO v_wallet_id, v_balance
    FROM public.wallets
    WHERE user_id = p_user_id
    FOR UPDATE;

    IF v_wallet_id IS NULL THEN
        RAISE EXCEPTION 'Wallet not found for user %', p_user_id;
    END IF;

    IF v_balance < p_amount THEN
        RAISE EXCEPTION 'Insufficient funds: need %, have %', p_amount, v_balance;
    END IF;

    -- 3. Deduct balance atomically
    UPDATE public.wallets
    SET balance = balance - p_amount,
        updated_at = now()
    WHERE id = v_wallet_id;

    -- 4. Insert pending DEBIT hold
    INSERT INTO public.transactions (
        wallet_id, amount, type, status, reference_id, metadata, expires_at
    ) VALUES (
        v_wallet_id,
        p_amount,
        'DEBIT',
        'PENDING',
        p_reference_id,
        COALESCE(p_metadata, '{}'::jsonb),
        COALESCE(p_expires_at, now() + interval '10 minutes')
    ) RETURNING * INTO v_transaction;

    RETURN row_to_json(v_transaction)::jsonb;
END;
$function$;
REVOKE ALL ON FUNCTION public.hold_credits_for_user(p_user_id uuid, p_amount numeric, p_reference_id text, p_metadata jsonb, p_expires_at timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hold_credits_for_user(p_user_id uuid, p_amount numeric, p_reference_id text, p_metadata jsonb, p_expires_at timestamp with time zone) TO service_role;

CREATE OR REPLACE FUNCTION public.parse_sweep_attempts(p_val text)
 RETURNS integer
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_trimmed text;
    v_norm text;
    v_len integer;
BEGIN
    IF p_val IS NULL THEN
        RETURN 0;
    END IF;

    v_trimmed := TRIM(p_val);
    IF v_trimmed = '' THEN
        RETURN 0;
    END IF;

    -- Explicit validation: input must consist solely of 1 or more ASCII digits
    IF NOT (v_trimmed ~ '^\d+$') THEN
        RETURN 0;
    END IF;

    -- Normalize leading zeros (e.g. '0000000002' -> '2', '0000' -> '0')
    v_norm := LTRIM(v_trimmed, '0');
    IF v_norm = '' THEN
        RETURN 0;
    END IF;

    v_len := length(v_norm);

    -- Strictly nested validation without any numeric conversion:
    -- If length > 10, value is >= 10,000,000,000, which exceeds signed 32-bit int max (2,147,483,647).
    -- If length = 10 and string is lexicographically greater than '2147483647', it also overflows signed 32-bit int.
    -- Return 2147483647 directly without casting, avoiding any integer or numeric overflow.
    IF v_len > 10 OR (v_len = 10 AND v_norm > '2147483647') THEN
        RETURN 2147483647;
    END IF;

    -- At this point, v_norm is strictly 1 to 10 digits and <= 2147483647.
    -- The cast is mathematically guaranteed not to overflow a signed 32-bit integer.
    RETURN v_norm::integer;
EXCEPTION
    WHEN OTHERS THEN
        RETURN 0;
END;
$function$;
REVOKE ALL ON FUNCTION public.parse_sweep_attempts(p_val text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.parse_sweep_attempts(p_val text) TO service_role;

CREATE OR REPLACE FUNCTION public.rollback_transaction(p_reference_id text, p_extra_metadata jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_transaction record;
BEGIN
    SELECT * INTO v_transaction
    FROM public.transactions
    WHERE reference_id = p_reference_id
    FOR UPDATE;

    IF v_transaction IS NULL THEN
        RAISE EXCEPTION 'Transaction % not found', p_reference_id;
    END IF;

    IF v_transaction.status != 'PENDING' THEN
        RAISE EXCEPTION 'Transaction is not PENDING (current status: %)', v_transaction.status;
    END IF;

    -- Refund the wallet atomically
    UPDATE public.wallets
    SET balance = balance + v_transaction.amount,
        updated_at = now()
    WHERE id = v_transaction.wallet_id;

    -- Mark as FAILED and merge optional metadata atomically
    UPDATE public.transactions
    SET status = 'FAILED',
        metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_extra_metadata, '{}'::jsonb),
        updated_at = now()
    WHERE id = v_transaction.id
    RETURNING * INTO v_transaction;

    RETURN row_to_json(v_transaction)::jsonb;
END;
$function$;
REVOKE ALL ON FUNCTION public.rollback_transaction(p_reference_id text, p_extra_metadata jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rollback_transaction(p_reference_id text, p_extra_metadata jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.set_asset_primary_media(p_asset_id uuid, p_media_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;
REVOKE ALL ON FUNCTION public.set_asset_primary_media(p_asset_id uuid, p_media_id uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_asset_primary_media(p_asset_id uuid, p_media_id uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.set_asset_primary_media_if_none(p_asset_id uuid, p_media_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;
REVOKE ALL ON FUNCTION public.set_asset_primary_media_if_none(p_asset_id uuid, p_media_id uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_asset_primary_media_if_none(p_asset_id uuid, p_media_id uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.set_character_primary_media(p_character_id uuid, p_media_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;
REVOKE ALL ON FUNCTION public.set_character_primary_media(p_character_id uuid, p_media_id uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_character_primary_media(p_character_id uuid, p_media_id uuid) TO service_role;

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
$function$;
REVOKE ALL ON FUNCTION public.set_character_primary_media_if_none(p_character_id uuid, p_media_id uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_character_primary_media_if_none(p_character_id uuid, p_media_id uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.set_element_primary_media(p_element_id uuid, p_media_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;
REVOKE ALL ON FUNCTION public.set_element_primary_media(p_element_id uuid, p_media_id uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_element_primary_media(p_element_id uuid, p_media_id uuid) TO service_role;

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
$function$;
REVOKE ALL ON FUNCTION public.set_element_primary_media_if_none(p_element_id uuid, p_media_id uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_element_primary_media_if_none(p_element_id uuid, p_media_id uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.try_cast_timestamptz(p_val text)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
    IF p_val IS NULL OR TRIM(p_val) = '' THEN
        RETURN NULL;
    END IF;
    RETURN p_val::timestamptz;
EXCEPTION
    WHEN OTHERS THEN
        RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.try_cast_timestamptz(p_val text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_cast_timestamptz(p_val text) TO service_role;

CREATE OR REPLACE FUNCTION public.unlink_asset_media_and_reap_orphan(p_asset_id uuid, p_media_id uuid, p_role text DEFAULT NULL::text)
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
$function$;
REVOKE ALL ON FUNCTION public.unlink_asset_media_and_reap_orphan(p_asset_id uuid, p_media_id uuid, p_role text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_asset_media_and_reap_orphan(p_asset_id uuid, p_media_id uuid, p_role text) TO service_role;

CREATE OR REPLACE FUNCTION public.unlink_character_media_and_reap_orphan(p_character_id uuid, p_media_id uuid, p_role text DEFAULT NULL::text)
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
$function$;
REVOKE ALL ON FUNCTION public.unlink_character_media_and_reap_orphan(p_character_id uuid, p_media_id uuid, p_role text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_character_media_and_reap_orphan(p_character_id uuid, p_media_id uuid, p_role text) TO service_role;

CREATE OR REPLACE FUNCTION public.unlink_element_media_and_reap_orphan(p_element_id uuid, p_media_id uuid, p_role text DEFAULT NULL::text)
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
$function$;
REVOKE ALL ON FUNCTION public.unlink_element_media_and_reap_orphan(p_element_id uuid, p_media_id uuid, p_role text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_element_media_and_reap_orphan(p_element_id uuid, p_media_id uuid, p_role text) TO service_role;

CREATE OR REPLACE FUNCTION public.update_credit_packages_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.update_credit_packages_updated_at() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_credit_packages_updated_at() TO service_role;

CREATE OR REPLACE FUNCTION public.update_updated_at_column()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.update_updated_at_column() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_updated_at_column() TO service_role;

CREATE OR REPLACE FUNCTION public.update_usage_events_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.update_usage_events_updated_at() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_usage_events_updated_at() TO service_role;

-- ─── 7. Triggers ────────────────────────────────────────────────────────────
CREATE TRIGGER credit_packages_updated_at BEFORE UPDATE ON credit_packages FOR EACH ROW EXECUTE FUNCTION update_credit_packages_updated_at();
CREATE TRIGGER update_failed_wallet_operations_updated_at BEFORE UPDATE ON failed_wallet_operations FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_transactions_updated_at BEFORE UPDATE ON transactions FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER trg_usage_events_updated_at BEFORE UPDATE ON usage_events FOR EACH ROW EXECUTE FUNCTION update_usage_events_updated_at();
CREATE TRIGGER update_wallets_updated_at BEFORE UPDATE ON wallets FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

NOTIFY pgrst, 'reload schema';
