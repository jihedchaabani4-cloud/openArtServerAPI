/**
 * System 6: Characters — Dedicated Database Repository (Internal)
 *
 * Interacts with the `characters` table (traits, persona, 3-view turnaround specs).
 * Isolated inside internal/db/ per Rule 6 and Rule 12.
 */
import { supabaseAdmin } from "./characterClient.js";
import { encodeCursor, decodeCursor } from "#shared";

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PROFILE_KEYS = ["archetype", "gender", "style", "traits", "keywords", "guidelines"];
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

function normalizePlainObject(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? { ...value } : {};
}

export function hydrateCharacterRow(row) {
    if (!row || typeof row !== "object") return row ?? null;
    const profile = normalizePlainObject(row.profile);
    return {
        ...row,
        profile,
        title: row.title ?? row.name,
        character_info: row.character_info ?? row.description ?? null,
        archetype: row.archetype ?? profile.archetype ?? null,
        gender: row.gender ?? profile.gender ?? null,
        style: row.style ?? profile.style ?? "Realistic",
        traits: row.traits ?? profile.traits ?? {},
        keywords: row.keywords ?? profile.keywords ?? [],
        guidelines: row.guidelines ?? profile.guidelines ?? null,
    };
}

function packCharacterWrite(payload = {}, existingProfile = null, { includeDefaultProfile = false } = {}) {
    const row = {};
    if (payload.id !== undefined) row.id = payload.id;
    if (payload.user_id !== undefined) row.user_id = payload.user_id;
    if (payload.project_id !== undefined) row.project_id = payload.project_id;
    if (payload.created_at !== undefined) row.created_at = payload.created_at;
    if (payload.updated_at !== undefined) row.updated_at = payload.updated_at;

    const nameVal = payload.name !== undefined
        ? payload.name
        : (payload.title !== undefined ? payload.title : payload.display_name);
    if (nameVal !== undefined) row.name = nameVal;

    const descVal = payload.description !== undefined ? payload.description : payload.character_info;
    if (descVal !== undefined) row.description = descVal;

    if (payload.is_favorited !== undefined) {
        row.is_favorited = Boolean(payload.is_favorited);
    } else if (payload.favorited !== undefined) {
        row.is_favorited = Boolean(payload.favorited);
    }

    const hasProfileInput =
        payload.profile !== undefined ||
        payload.more_details !== undefined ||
        PROFILE_KEYS.some((key) => payload[key] !== undefined);

    if (hasProfileInput) {
        const nextProfile = {
            ...normalizePlainObject(existingProfile),
            ...normalizePlainObject(payload.profile),
        };
        for (const key of PROFILE_KEYS) {
            if (payload[key] !== undefined) {
                nextProfile[key] = payload[key];
            }
        }
        if (payload.more_details !== undefined) {
            nextProfile.traits = {
                ...normalizePlainObject(nextProfile.traits),
                more_details: payload.more_details,
            };
        }
        row.profile = nextProfile;
    } else if (includeDefaultProfile) {
        row.profile = {};
    }

    return row;
}

export class CharacterRepository {
    constructor() {
        this.tableName = "characters";
    }

    /**
     * Override: use service-role client so character writes bypass RLS.
     */
    client() {
        return supabaseAdmin;
    }

    async findById(id, select = "*") {
        const { data, error } = await this.client().from(this.tableName).select(select).eq("id", id).maybeSingle();
        if (error) throw error;
        return hydrateCharacterRow(data);
    }

    async _resolveProfileForPatch(id, fields) {
        const needsExistingMerge =
            fields &&
            fields.profile === undefined &&
            (fields.more_details !== undefined || PROFILE_KEYS.some((key) => fields[key] !== undefined));
        if (!needsExistingMerge) return null;
        const { data } = await this.client().from(this.tableName).select("profile").eq("id", id).maybeSingle();
        return data?.profile ?? null;
    }

    async updateFields(id, fields) {
        const existingProfile = await this._resolveProfileForPatch(id, fields);
        const patch = packCharacterWrite(fields, existingProfile);
        if (!Object.keys(patch).length) {
            return this.findById(id);
        }
        const { data, error } = await this.client().from(this.tableName).update(patch).eq("id", id).select().single();
        if (error) throw error;
        return hydrateCharacterRow(data);
    }

    async delete(id) {
        const { error } = await this.client().from(this.tableName).delete().eq("id", id);
        if (error) throw error;
    }

    // ── CRUD operations ──────────────────────────────────────────────────────

    /**
     * Creates or updates a character record.
     * @param {Object} payload - Fields to upsert
     * @param {string} [conflictCol="id"] - Conflict target column
     */
    async upsert(payload, conflictCol = "id") {
        const dbRow = packCharacterWrite(payload, null, { includeDefaultProfile: true });
        const { data, error } = await this.client()
            .from("characters")
            .upsert(dbRow, { onConflict: conflictCol })
            .select()
            .maybeSingle();
        if (error) throw error;
        return hydrateCharacterRow(data);
    }

    /**
     * Finds a character by id.
     * @param {string} id - Character UUID
     */
    async findByCharacterId(id) {
        if (!id || !SAFE_ID_RE.test(String(id))) {
            return null;
        }
        const safeId = String(id);
        const { data, error } = await this.client()
            .from("characters")
            .select("*")
            .eq("id", safeId)
            .maybeSingle();
        if (error) throw error;
        return hydrateCharacterRow(data);
    }

    /**
     * Lists all characters belonging to a project directly via `characters.project_id`.
     * @param {string} projectId
     */
    async findByProject(projectId) {
        if (!projectId || !SAFE_ID_RE.test(String(projectId))) {
            return [];
        }
        const { data, error } = await this.client()
            .from("characters")
            .select("*")
            .eq("project_id", String(projectId))
            .order("created_at", { ascending: false });
        if (error) throw error;
        return (data || []).map(hydrateCharacterRow);
    }

    /**
     * Updates character fields by id.
     * @param {string} id - Character UUID
     * @param {Object} fields - Columns or profile fields to patch
     */
    async updateCharacterFields(id, fields) {
        if (!id || !SAFE_ID_RE.test(String(id))) {
            return null;
        }
        const safeId = String(id);
        const existingProfile = await this._resolveProfileForPatch(safeId, fields);
        const patch = packCharacterWrite(fields, existingProfile);
        if (!Object.keys(patch).length) {
            return this.findByCharacterId(safeId);
        }
        const { data, error } = await this.client()
            .from("characters")
            .update(patch)
            .eq("id", safeId)
            .select()
            .maybeSingle();
        if (error) throw error;
        return hydrateCharacterRow(data);
    }

    async updateCharacter(id, fields) {
        return this.updateCharacterFields(id, fields);
    }

    /**
     * Deletes a character by id.
     * @param {string} id - Character UUID
     */
    async deleteById(id) {
        if (!id || !SAFE_ID_RE.test(String(id))) {
            return;
        }
        const safeId = String(id);
        const { error } = await this.client()
            .from("characters")
            .delete()
            .eq("id", safeId);
        if (error) throw error;
    }

    /**
     * Keyset-paginated character listing scoped to a user with optional project & favorite filters.
     * Uses `ORDER BY created_at DESC, id DESC LIMIT (limit + 1)` backed by composite cursor indexes.
     *
     * @param {Object} params
     * @param {string} params.userId
     * @param {string|null} [params.projectId=null]
     * @param {boolean|undefined} [params.favorited=undefined]
     * @param {number} [params.limit=20]
     * @param {{ v: 1, t: string, id: string }|null} [params.decodedCursor=null]
     * @param {string|null} [params.cursor=null]
     * @returns {Promise<{ items: Array<Object>, hasMore: boolean, nextCursor: string|null }>}
     */
    async listPaginated({
        userId,
        projectId = null,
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
            .from(this.tableName)
            .select("*")
            .eq("user_id", String(userId));

        if (projectId) {
            query = query.eq("project_id", String(projectId));
        }
        if (favorited !== undefined && favorited !== null) {
            query = query.eq("is_favorited", Boolean(favorited));
        }
        if (resolvedCursor) {
            const cursorTs = toIsoUtcTimestamp(resolvedCursor.t);
            if (cursorTs && resolvedCursor.id) {
                query = query.or(
                    `created_at.lt.${cursorTs},and(created_at.eq.${cursorTs},id.lt.${resolvedCursor.id})`
                );
            }
        }

        const { data, error } = await query
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(safeLimit + 1);
        if (error) throw error;

        const rows = Array.isArray(data) ? data : [];
        const hasMore = rows.length > safeLimit;
        const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
        const items = pageRows.map(hydrateCharacterRow);

        const lastRow = pageRows[pageRows.length - 1] || null;
        const lastTs = lastRow?.created_at ? toIsoUtcTimestamp(lastRow.created_at) : null;
        const nextCursor =
            hasMore && lastTs && lastRow?.id
                ? encodeCursor({ v: 1, t: lastTs, id: lastRow.id })
                : null;

        return { items, hasMore, nextCursor };
    }

    async findByProjectOrWorkflowIds({ projectId } = {}) {
        return this.findByProject(projectId);
    }
}

export const characterRepository = new CharacterRepository();
export default characterRepository;
