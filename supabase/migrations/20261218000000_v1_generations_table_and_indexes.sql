-- =============================================================================
-- Migration: Phase 2 Headless /v1/* Generations Table, RLS & Wallet Hold Indexes
-- Ticket: #42 (P2-T1)
--
--   1. Create public.generations table (generation jobs, credits, webhooks,
--      idempotency, and lineage foreign keys).
--   2. Apply Stage 1 & Rule R6 RLS lock (service_role policy + uniform grants,
--      revoking all privileges from PUBLIC, anon, authenticated).
--   3. Add composite keyset cursor, FK, idempotency, and wallet pending-debit
--      indexes on public.generations and public.transactions.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Create public.generations
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.generations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES public.project(id) ON DELETE CASCADE,
    asset_id uuid REFERENCES public.assets(id) ON DELETE SET NULL,
    character_id uuid REFERENCES public.characters(id) ON DELETE SET NULL,
    media_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
    model text NOT NULL,
    modality text NOT NULL CHECK (modality IN ('image', 'video')),
    operation text NOT NULL,
    workflow_id text NOT NULL,
    status text NOT NULL CHECK (status IN ('queued', 'processing', 'succeeded', 'failed', 'canceled')),
    input jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(input) = 'object'),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    credits_held numeric(15,2) NOT NULL DEFAULT 0 CHECK (credits_held >= 0),
    credits_charged numeric(15,2) NOT NULL DEFAULT 0 CHECK (credits_charged >= 0),
    billing_reference_id text UNIQUE,
    error_code text,
    error_message text,
    webhook_url text,
    webhook_events text[] NOT NULL DEFAULT ARRAY['generation.completed', 'generation.failed']::text[],
    idempotency_key text,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    completed_at timestamptz
);

-- -----------------------------------------------------------------------------
-- 2. RLS Lock (Stage 1 & Rule R6)
-- -----------------------------------------------------------------------------

ALTER TABLE public.generations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role can manage generations" ON public.generations;
CREATE POLICY "Service role can manage generations"
    ON public.generations
    AS PERMISSIVE
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.generations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.generations TO service_role;

-- -----------------------------------------------------------------------------
-- 3. Composite Cursor, FK, Idempotency & Wallet Hold Indexes
-- -----------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_generations_user_cursor
    ON public.generations (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_generations_project_cursor
    ON public.generations (project_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_generations_asset_cursor
    ON public.generations (asset_id, created_at DESC, id DESC)
    WHERE (asset_id IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_generations_character_id
    ON public.generations (character_id)
    WHERE (character_id IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS idx_generations_user_idem
    ON public.generations (user_id, idempotency_key)
    WHERE (idempotency_key IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_transactions_wallet_cursor
    ON public.transactions (wallet_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_transactions_wallet_pending_debits
    ON public.transactions (wallet_id)
    WHERE (type = 'DEBIT' AND status = 'PENDING');

NOTIFY pgrst, 'reload schema';

COMMIT;
