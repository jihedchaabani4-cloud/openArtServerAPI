-- Ticket #14 (T8): Drop superseded legacy *_workflow_* SQL RPCs once zero callers remain
-- All callers now use *_asset_*, *_character_*, and *_element_* RPCs (Spec #6 / ADR-0010).

BEGIN;

DROP FUNCTION IF EXISTS public.attach_workflow_reference_media(uuid, uuid, text, integer, boolean);
DROP FUNCTION IF EXISTS public.create_generation_placeholder_atomic(uuid, uuid, text, text, uuid, text, integer, integer, text, jsonb, uuid, uuid, text, jsonb);
DROP FUNCTION IF EXISTS public.create_workflow_with_placeholder_media(uuid, uuid, text, text, uuid, text);
DROP FUNCTION IF EXISTS public.set_workflow_primary_media(uuid, uuid);
DROP FUNCTION IF EXISTS public.set_workflow_primary_media_if_none(uuid, uuid);
DROP FUNCTION IF EXISTS public.unlink_workflow_media_and_reap_orphan(uuid, uuid, text);

NOTIFY pgrst, 'reload schema';

COMMIT;
