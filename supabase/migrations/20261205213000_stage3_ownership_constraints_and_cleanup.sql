-- =============================================================================
-- Stage 3 Migration:
--   1. Enforce NOT NULL + auth.users(id) ON DELETE CASCADE FKs on
--      public.project.user_id and public.assets.user_id (+ full FK indexes).
--   2. Drop unused credit_packages.yearly_price column (all NULL).
--   (media.step_id intentionally kept: actively classifies all live media rows.)
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Lock down public.project.user_id (NOT NULL + FK + index)
-- -----------------------------------------------------------------------------
ALTER TABLE public.project
    ALTER COLUMN user_id SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.project'::regclass
          AND conname = 'project_user_id_fkey'
    ) THEN
        ALTER TABLE public.project
            ADD CONSTRAINT project_user_id_fkey
            FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_project_user_id
    ON public.project (user_id);

-- -----------------------------------------------------------------------------
-- 2. Lock down public.assets.user_id (NOT NULL + FK + clean full index)
-- -----------------------------------------------------------------------------
ALTER TABLE public.assets
    ALTER COLUMN user_id SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.assets'::regclass
          AND conname = 'assets_user_id_fkey'
    ) THEN
        ALTER TABLE public.assets
            ADD CONSTRAINT assets_user_id_fkey
            FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
    END IF;
END $$;

DROP INDEX IF EXISTS public.idx_assets_user_id;
CREATE INDEX idx_assets_user_id
    ON public.assets (user_id);

-- -----------------------------------------------------------------------------
-- 3. Drop unused credit_packages.yearly_price
-- -----------------------------------------------------------------------------
ALTER TABLE public.credit_packages
    DROP COLUMN IF EXISTS yearly_price;

NOTIFY pgrst, 'reload schema';

COMMIT;
