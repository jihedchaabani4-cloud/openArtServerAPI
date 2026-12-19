/**
 * ElementRepository
 * Low-level Supabase persistence for the standalone `element` table.
 *
 * buildPatch() — strict whitelist: only explicitly provided fields are included.
 * Direct lookups by `element.id` and `element.project_id` (zero workflow_id or primary_media_id columns).
 */

import { supabase, supabaseAdmin } from "./elementClient.js";
import { createLogger, encodeCursor, decodeCursor } from "#shared";

const elementRepositoryLogger = createLogger("elements:repository");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const STRICT_ISO_UTC_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

function toIsoUtcTimestamp(value) {
    if (typeof value === "string") {
        const normalized = value
            .trim()
            .replace(" ", "T")
            .replace(/\+00(?::00)?$/, "Z");
        if (STRICT_ISO_UTC_Z_RE.test(normalized)) {
            return normalized;
        }
    }
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
        return parsed.toISOString();
    }
    return null;
}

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
     * Keyset-paginated element listing scoped to a user with optional project, element_type, and favorite filters.
     * Uses `ORDER BY create_time DESC, id DESC LIMIT (limit + 1)` backed by composite cursor indexes.
     *
     * @param {Object} params
     * @param {string} params.userId
     * @param {string|null} [params.projectId=null]
     * @param {string|null} [params.elementType=null]
     * @param {boolean|undefined} [params.favorited=undefined]
     * @param {number} [params.limit=20]
     * @param {{ v: 1, t: string, id: string }|null} [params.decodedCursor=null]
     * @param {string|null} [params.cursor=null]
     * @returns {Promise<{ items: Array<Object>, hasMore: boolean, nextCursor: string|null }>}
     */
    async listPaginated({
        userId,
        projectId = null,
        elementType = null,
        favorited = undefined,
        limit = 20,
        decodedCursor = null,
        cursor = null,
    } = {}) {
        if (!userId || !SAFE_ID_RE.test(String(userId))) {
            return { items: [], hasMore: false, nextCursor: null };
        }
        if (projectId && !SAFE_ID_RE.test(String(projectId))) {
            return { items: [], hasMore: false, nextCursor: null };
        }

        const parsedLimit = Number(limit);
        const safeLimit =
            Number.isInteger(parsedLimit) && parsedLimit >= 1
                ? Math.min(parsedLimit, 100)
                : 20;

        const resolvedCursor =
            decodedCursor && typeof decodedCursor === "object"
                ? decodedCursor
                : typeof cursor === "string" && cursor.trim()
                    ? decodeCursor(cursor.trim(), { mode: "timestamp" })
                    : null;

        let query = this.client()
            .from("elements")
            .select("*")
            .eq("user_id", String(userId));

        if (projectId) {
            query = query.eq("project_id", String(projectId));
        }
        if (typeof elementType === "string" && elementType.trim()) {
            query = query.eq("element_type", elementType.trim().toLowerCase());
        }
        if (favorited !== undefined && favorited !== null) {
            query = query.eq("is_favorited", Boolean(favorited));
        }
        if (resolvedCursor) {
            const cursorTs = toIsoUtcTimestamp(resolvedCursor.t);
            if (cursorTs && resolvedCursor.id) {
                query = query.or(
                    `create_time.lt.${cursorTs},and(create_time.eq.${cursorTs},id.lt.${resolvedCursor.id})`
                );
            }
        }

        const { data, error } = await query
            .order("create_time", { ascending: false })
            .order("id", { ascending: false })
            .limit(safeLimit + 1);
        if (error) throw error;

        const rows = Array.isArray(data) ? data : [];
        const hasMore = rows.length > safeLimit;
        const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;

        const lastRow = pageRows[pageRows.length - 1] || null;
        const rawTs = lastRow?.create_time ?? lastRow?.created_at ?? null;
        const lastTs = rawTs ? toIsoUtcTimestamp(rawTs) : null;
        const nextCursor =
            hasMore && lastTs && lastRow?.id
                ? encodeCursor({ v: 1, t: lastTs, id: lastRow.id })
                : null;

        return { items: pageRows, hasMore, nextCursor };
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
