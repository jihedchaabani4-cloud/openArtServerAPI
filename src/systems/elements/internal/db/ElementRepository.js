/**
 * ElementRepository
 * Low-level Supabase persistence for the standalone `element` table.
 *
 * buildPatch() — strict whitelist: only explicitly provided fields are included.
 * Direct lookups by `element.id` and `element.project_id` (zero workflow_id or primary_media_id columns).
 */

import { supabase, supabaseAdmin } from "./elementClient.js";
import { createLogger } from "#shared";

const elementRepositoryLogger = createLogger("elements:repository");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Normalize guidelines to a plain string.
 * Accepts: string | string[] | null | undefined.
 */
function normalizeGuidelines(value) {
    if (value === undefined) return undefined;
    if (value === null) return "";
    if (Array.isArray(value)) {
        return value.map((g) => String(g).trim()).filter(Boolean).join("\n");
    }
    return String(value).trim();
}

/**
 * Build a strict partial-update patch — only fields present in `updates` are included.
 * Allowed writable fields: name, description, guidelines, element_type, user_id, project_id,
 * is_favorited.
 */
function buildPatch(updates = {}) {
    const patch = {};

    if (updates.name !== undefined) {
        patch.name = String(updates.name || "").replace(/^@+/, "").trim();
    }
    if (updates.description !== undefined) {
        patch.description = updates.description == null
            ? null
            : String(updates.description).trim() || null;
    }
    if (updates.guidelines !== undefined) {
        patch.guidelines = normalizeGuidelines(updates.guidelines);
    }
    if (updates.element_type !== undefined) {
        patch.element_type = updates.element_type;
    }
    if (updates.user_id !== undefined) {
        patch.user_id = updates.user_id;
    }
    if (updates.project_id !== undefined) {
        patch.project_id = updates.project_id;
    }
    if (updates.is_favorited !== undefined) {
        patch.is_favorited = Boolean(updates.is_favorited);
    }

    return patch;
}

// ─── Repository class ──────────────────────────────────────────────────────────

export class ElementRepository {
    constructor(client = null) {
        this.dbClient = client && typeof client.from === "function" ? client : null;
    }

    client() {
        return this.dbClient || supabaseAdmin || supabase;
    }

    // ── Reads ──────────────────────────────────────────────────────────────────

    async findById(id) {
        const { data, error } = await this.client()
            .from("elements")
            .select("*")
            .eq("id", id)
            .maybeSingle();
        if (error) throw error;
        return data || null;
    }

    /**
     * Lists all elements belonging to a project directly via `element.project_id`.
     * @param {string} projectId
     */
    async findByProject(projectId) {
        if (!projectId) return [];
        const { data, error } = await this.client()
            .from("elements")
            .select("*")
            .eq("project_id", projectId)
            .order("create_time", { ascending: false });
        if (error) throw error;
        return data || [];
    }

    async findByName(name, projectId) {
        if (!name || !projectId) return null;
        const { data, error } = await this.client()
            .from("elements")
            .select("*")
            .eq("project_id", projectId)
            .ilike("name", name)
            .maybeSingle();
        if (error) throw error;
        return data || null;
    }

    async list({ projectId } = {}) {
        return this.findByProject(projectId);
    }

    /**
     * Resolve by native element UUID (`element.id`).
     */
    async resolveRecord(id) {
        if (!id || !UUID_RE.test(String(id))) return null;
        return this.findById(id);
    }

    // ── Writes ─────────────────────────────────────────────────────────────────

    async create(payload = {}) {
        const insertPayload = {
            guidelines: "",
            is_favorited: false,
            ...buildPatch(payload),
            ...(payload.element_type ? { element_type: payload.element_type } : {}),
        };

        const { data, error } = await this.client()
            .from("elements")
            .insert(insertPayload)
            .select()
            .single();
        if (error) throw error;
        return data;
    }

    async update(id, updates) {
        if (!id || !UUID_RE.test(String(id))) return null;
        const patch = buildPatch(updates);
        if (!Object.keys(patch).length) {
            return this.resolveRecord(id);
        }

        const { data, error } = await this.client()
            .from("elements")
            .update(patch)
            .eq("id", id)
            .select();
        if (error) {
            elementRepositoryLogger.error({ id, err: error }, "ElementRepository update error");
            throw error;
        }
        return data?.[0] || null;
    }

    async deleteById(id) {
        if (!id || !UUID_RE.test(String(id))) return null;
        const { data, error } = await this.client()
            .from("elements")
            .delete()
            .eq("id", id)
            .select();
        if (error) {
            elementRepositoryLogger.error({ id, err: error }, "ElementRepository deleteById error");
            throw error;
        }
        return data?.[0] || null;
    }
}

export const elementRepository = new ElementRepository();
export default elementRepository;
