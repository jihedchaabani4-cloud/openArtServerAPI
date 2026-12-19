/**
 * System 4: Media & Storage — Assets Isolated Database Client
 * Strictly isolates database client access inside internal/assets/db/.
 */
import { supabase, supabaseAdmin } from "#shared/db/supabase.js";

export function getAssetDbClient() {
    return supabaseAdmin || supabase;
}

export { supabase, supabaseAdmin };
