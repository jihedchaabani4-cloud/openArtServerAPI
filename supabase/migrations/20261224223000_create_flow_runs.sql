-- =============================================================================
-- Migration: flow-engine V1 History-Only Run Table (public.flow_runs)
-- Spec: #48 / Ticket: #49 (ADR-0021, ADR-0022)
--
--   1. Create public.flow_runs (history-only metadata, per-node summaries,
--      compact <= 64 KB final_output; never stores $trigger inputs, prompts,
--      or intermediate node payloads).
--   2. Add partial unique idempotency index, composite keyset cursor index,
--      stuck-running partial index, and updated_at trigger.
--   3. Apply mandatory Stage 1 service_role-only RLS lock & REVOKE ALL from
--      PUBLIC, anon, authenticated.
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.flow_runs (
    id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                 uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    flow_id                 uuid NULL,
    client_idempotency_key  text NULL,
    status                  text NOT NULL DEFAULT 'pending'
                                CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    total_cost_credits      numeric(12, 4) NOT NULL DEFAULT 0 CHECK (total_cost_credits >= 0),
    final_output            jsonb NULL,
    node_summaries          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(node_summaries) = 'object'),
    error_summary           jsonb NULL,
    started_at              timestamptz NULL,
    finished_at             timestamptz NULL,
    created_at              timestamptz NOT NULL DEFAULT now(),
    updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_flow_runs_client_idem
    ON public.flow_runs (user_id, client_idempotency_key)
    WHERE (client_idempotency_key IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_flow_runs_user_cursor
    ON public.flow_runs (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_flow_runs_stuck_running
    ON public.flow_runs (started_at ASC)
    WHERE (status = 'running');

DROP TRIGGER IF EXISTS trg_flow_runs_updated_at ON public.flow_runs;
CREATE TRIGGER trg_flow_runs_updated_at
    BEFORE UPDATE ON public.flow_runs
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Mandatory Stage 1 RLS Lock (service_role only)
ALTER TABLE public.flow_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role can manage flow_runs" ON public.flow_runs;
CREATE POLICY "Service role can manage flow_runs"
    ON public.flow_runs
    AS PERMISSIVE
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.flow_runs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.flow_runs TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
