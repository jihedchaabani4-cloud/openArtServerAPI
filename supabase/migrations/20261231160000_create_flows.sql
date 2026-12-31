-- =============================================================================
-- Migration: flow-engine Persistent Flow Definitions Table (public.flows)
-- Spec: #73 (ADR-0021, ADR-0022 §2/§3, ADR-0023)
--
--   1. Create public.flows for reusable user-authored and platform-trusted
--      declarative Flow definitions (in-place overwrite, no versioning per ADR-0022 §3).
--   2. Enforce structural trust/ownership invariant at DB level:
--      user flows MUST have a valid auth.users(id) user_id;
--      platform flows MUST have user_id IS NULL.
--   3. Add keyset pagination indexes and updated_at trigger.
--   4. Apply mandatory Stage 1 service_role-only RLS lock & REVOKE ALL from
--      PUBLIC, anon, authenticated.
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.flows (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    trust       text NOT NULL DEFAULT 'user' CHECK (trust IN ('user', 'platform')),
    name        text NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 120),
    description text NULL CHECK (description IS NULL OR char_length(description) <= 1000),
    definition  jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_flows_trust_owner CHECK (
        (trust = 'user' AND user_id IS NOT NULL)
        OR (trust = 'platform' AND user_id IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_flows_user_cursor
    ON public.flows (user_id, updated_at DESC, id DESC)
    WHERE (trust = 'user');

CREATE INDEX IF NOT EXISTS idx_flows_platform_cursor
    ON public.flows (updated_at DESC, id DESC)
    WHERE (trust = 'platform');

DROP TRIGGER IF EXISTS trg_flows_updated_at ON public.flows;
CREATE TRIGGER trg_flows_updated_at
    BEFORE UPDATE ON public.flows
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Mandatory Stage 1 RLS Lock (service_role only)
ALTER TABLE public.flows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role can manage flows" ON public.flows;
CREATE POLICY "Service role can manage flows"
    ON public.flows
    AS PERMISSIVE
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.flows FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.flows TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
