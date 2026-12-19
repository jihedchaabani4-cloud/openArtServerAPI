/**
 * Folders Peer Module — Isolated Database Client (Rule R12)
 */
import { supabase, supabaseAdmin } from "#shared/db/supabase.js";

export function getFolderDbClient() {
    return supabaseAdmin || supabase;
}

export { supabase, supabaseAdmin };
