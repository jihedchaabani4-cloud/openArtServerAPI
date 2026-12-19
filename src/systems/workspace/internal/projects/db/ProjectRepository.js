/**
 * System 8: Workspace — Project Database Repository (Internal)
 * Persistence layer for `project` table.
 */
import { encodeCursor, ValidationError } from "#shared";
import { supabase, supabaseAdmin } from "./projectClient.js";
import { WorkspaceValidationError } from "../../errors.js";

const STRICT_ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|\+00:00)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeCursorTimestamp(raw) {
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (STRICT_ISO_UTC_RE.test(trimmed)) {
            return trimmed;
        }
        const pgUtcNormalized = trimmed.replace(" ", "T").replace(/\+00$/, "+00:00");
        if (STRICT_ISO_UTC_RE.test(pgUtcNormalized)) {
            return pgUtcNormalized;
        }
    }
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
        return parsed.toISOString();
    }
    return String(raw || "");
}

function extractThumbnailUrl(row) {
    if (!row || typeof row !== "object") return null;
    if (typeof row.thumbnail_url === "string" && row.thumbnail_url.trim()) {
        return row.thumbnail_url;
    }
    const mediaList = Array.isArray(row.media) ? row.media : [];
    const valid = mediaList
        .filter(
            (m) =>
                m &&
                typeof m.url === "string" &&
                m.url.trim().length > 0 &&
                String(m.status || "").toLowerCase() !== "failed"
        )
        .sort((a, b) => String(b.create_time || "").localeCompare(String(a.create_time || "")));
    return valid[0]?.url || null;
}

/**
 * Restricts the embedded `media` resource to the single latest non-failed row with a URL
 * (embedded filters only prune embedded rows, never parent project rows).
 */
function withLatestThumbnail(query) {
    return query
        .not("media.url", "is", null)
        .or("status.is.null,status.neq.failed", { referencedTable: "media" })
        .order("create_time", { referencedTable: "media", ascending: false })
        .limit(1, { referencedTable: "media" });
}

function createInvalidCursorError() {
    const err = new ValidationError("invalid_cursor", "Invalid pagination cursor.", {
        statusCode: 400,
        context: { param: "cursor" },
    });
    err.param = "cursor";
    return err;
}

export class ProjectRepository {
    constructor(client = null) {
        this.dbClient = client && typeof client.from === "function" ? client : null;
        this.tableName = "project";
    }

    client() {
        return this.dbClient || supabaseAdmin || supabase;
    }

    /**
     * Atomically provisions or returns the user's single default project
     * via the SECURITY DEFINER `ensure_default_project(p_user_id)` RPC.
     */
    async ensureDefaultProject(userId) {
        if (!userId) {
            throw new WorkspaceValidationError("User ID is required to resolve default project", {
                field: "user_id",
            });
        }
        const { data, error } = await this.client().rpc("ensure_default_project", {
            p_user_id: userId,
        });
        if (error) throw error;
        const row = Array.isArray(data) ? data[0] : data;
        return row || null;
    }

    /**
     * Finds the user's default project (`is_default = true`), or null when none exists yet.
     */
    async findDefaultByUser(userId) {
        if (!userId) return null;
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, user_id, project_name, is_default, create_time")
            .eq("user_id", userId)
            .eq("is_default", true)
            .maybeSingle();
        if (error) throw error;
        return data || null;
    }

    /**
     * Finds an owned project by ID with its latest non-failed media thumbnail URL.
     * Returns null if not found or owned by another user.
     */
    async findOwnedWithThumbnail(projectId, userId) {
        if (!projectId || !userId) return null;
        let query = this.client()
            .from(this.tableName)
            .select(`
                id,
                user_id,
                project_name,
                is_default,
                create_time,
                media:media(url, status, create_time)
            `)
            .eq("id", projectId)
            .eq("user_id", userId);
        query = withLatestThumbnail(query);

        const { data, error } = await query.maybeSingle();
        if (error) throw error;
        if (!data || data.user_id !== userId) {
            return null;
        }
        return {
            ...data,
            thumbnail_url: extractThumbnailUrl(data),
        };
    }

    /**
     * Keyset-paginated project list for userId ordered by `create_time DESC, id DESC`.
     * Hydrates each row with its latest non-failed `thumbnail_url`.
     */
    async listPaginated({ userId, limit = 20, decodedCursor = null } = {}) {
        if (!userId) {
            return { items: [], hasMore: false, nextCursor: null };
        }
        const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 20;

        let query = this.client()
            .from(this.tableName)
            .select(`
                id,
                user_id,
                project_name,
                is_default,
                create_time,
                media:media(url, status, create_time)
            `)
            .eq("user_id", userId);

        if (decodedCursor !== null && decodedCursor !== undefined) {
            const safeT = typeof decodedCursor.t === "string" ? decodedCursor.t.trim() : "";
            const safeId = typeof decodedCursor.id === "string" ? decodedCursor.id.trim() : "";
            if (!STRICT_ISO_UTC_RE.test(safeT) || !UUID_RE.test(safeId)) {
                throw createInvalidCursorError();
            }
            query = query.or(`create_time.lt.${safeT},and(create_time.eq.${safeT},id.lt.${safeId})`);
        }

        query = withLatestThumbnail(
            query
                .order("create_time", { ascending: false })
                .order("id", { ascending: false })
                .limit(safeLimit + 1)
        );

        const { data, error } = await query;
        if (error) throw error;

        const rows = (data || []).map((row) => ({
            ...row,
            thumbnail_url: extractThumbnailUrl(row),
        }));

        const hasMore = rows.length > safeLimit;
        const items = hasMore ? rows.slice(0, safeLimit) : rows;
        const lastItem = hasMore && items.length > 0 ? items[items.length - 1] : null;
        const nextCursor =
            lastItem && lastItem.create_time && lastItem.id
                ? encodeCursor({
                      v: 1,
                      t: normalizeCursorTimestamp(lastItem.create_time),
                      id: lastItem.id,
                  })
                : null;

        return { items, hasMore, nextCursor };
    }

    async findById(id, select = "*") {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select(select)
            .eq("id", id)
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    async updateFields(id, fields) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .update(fields)
            .eq("id", id)
            .select()
            .single();
        if (error) throw error;
        return data;
    }

    async delete(id) {
        const { error } = await this.client()
            .from(this.tableName)
            .delete()
            .eq("id", id);
        if (error) throw error;
        return true;
    }

    async deleteById(id) {
        return this.delete(id);
    }

    async createProject({ name }) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .insert({ name })
            .select()
            .single();
        if (error) throw error;
        return data;
    }

    async findAll() {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("*")
            .order("create_time", { ascending: false });
        if (error) throw error;
        return data;
    }

    async updateName(id, name) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .update({ name })
            .eq("id", id)
            .select()
            .single();
        if (error) throw error;
        return data;
    }

    /**
     * Returns all projects owned by userId with their latest media preview thumbnail.
     */
    async findProjectsWithThumbnails(userId) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select(`
                *,
                media:media(url, status, create_time)
            `)
            .eq("user_id", userId)
            .order("create_time", { ascending: false })
            .order("create_time", { referencedTable: "media", ascending: false })
            .limit(1, { referencedTable: "media" });
        if (error) throw error;
        return (data || []).map((row) => ({
            ...row,
            thumbnail_url: extractThumbnailUrl(row),
        }));
    }

    /**
     * Inserts a new project scoped to userId.
     */
    async insertProject({ projectName, userId }) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .insert([{ project_name: projectName, user_id: userId }])
            .select()
            .single();
        if (error) throw error;
        return data;
    }

    /**
     * Finds a single project by id and confirms ownership by userId.
     */
    async findOwnedProject(id, userId) {
        const query = this.client()
            .from(this.tableName)
            .select("id, user_id, project_name, is_default, create_time")
            .eq("id", id);
        const res = typeof query.maybeSingle === "function"
            ? await query.maybeSingle()
            : await query.single().catch((err) => ({ data: null, error: err }));
        const { data, error } = res || {};
        if (error || !data || data.user_id !== userId) {
            return null;
        }
        return data;
    }

    /**
     * Updates project_name scoped to owner userId.
     */
    async updateProjectName(id, userId, projectName) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .update({ project_name: projectName })
            .eq("id", id)
            .eq("user_id", userId)
            .select()
            .single();
        if (error) throw error;
        return data;
    }

    /**
     * Deletes a project scoped to owner userId.
     */
    async deleteOwnedProject(id, userId) {
        const { error } = await this.client()
            .from(this.tableName)
            .delete()
            .eq("id", id)
            .eq("user_id", userId);
        if (error) throw error;
        return true;
    }

    /**
     * Returns all projects owned by userId.
     * If projectId is provided, scopes to that single project (ownership check).
     */
    async findByUser(userId, projectId = null) {
        let query = this.client()
            .from(this.tableName)
            .select("id, user_id")
            .eq("user_id", userId);
        if (projectId) query = query.eq("id", projectId);
        const { data, error } = await query;
        if (error) throw error;
        return data || [];
    }

    /**
     * Returns the most recent project owned by userId, or null when none exists.
     */
    async findMostRecentForUser(userId) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, user_id")
            .eq("user_id", userId)
            .order("create_time", { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw error;
        return data || null;
    }
}

export const projectRepository = new ProjectRepository();
export default projectRepository;
