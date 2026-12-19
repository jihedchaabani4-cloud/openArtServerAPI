/**
 * Projects Peer Module — Isolated Database Client (Rule R12)
 */
import { supabase, supabaseAdmin } from "#shared/db/supabase.js";

export function getProjectDbClient() {
    return supabaseAdmin || supabase;
}

export { supabase, supabaseAdmin };
