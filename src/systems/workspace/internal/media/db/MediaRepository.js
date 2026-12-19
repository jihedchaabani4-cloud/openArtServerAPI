import { encodeCursor } from "#shared";
import { supabase, supabaseAdmin } from "./mediaClient.js";
import { MEDIA_IN_FLIGHT_STATUSES } from "../services/mediaStatus.js";

const METADATA_KEYS = new Set([
    "width",
    "height",
    "duration_ms",
    "fps",
    "has_audio",
    "codec",
    "thumbnail_url",
    "aspect_ratio",
    "sample_rate",
    "channels",
]);

const DB_MEDIA_COLUMNS = new Set([
    "id",
    "project_id",
    "user_id",
    "step_id",
    "url",
    "media_type",
    "mime_type",
    "file_size",
    "metadata",
    "create_time",
    "status",
    "error_message",
    "generation_config",
]);

const SAFE_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/i;
const SAFE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlainObject(val) {
    return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function assertValidTimestampCursor(decodedCursor) {
    if (!decodedCursor) return;
    if (
        typeof decodedCursor !== "object" ||
        Array.isArray(decodedCursor) ||
        typeof decodedCursor.t !== "string" ||
        !SAFE_ISO_TIMESTAMP_RE.test(decodedCursor.t) ||
        Number.isNaN(Date.parse(decodedCursor.t)) ||
        typeof decodedCursor.id !== "string" ||
        !SAFE_UUID_RE.test(decodedCursor.id)
    ) {
        throw new Error("Invalid pagination cursor.");
    }
}

function normalizeMediaRow(row) {
    if (!row || typeof row !== "object") return row;
    if (row.metadata === undefined && row.width === undefined && row.height === undefined) {
        return row;
    }
    const meta = isPlainObject(row.metadata) ? { ...row.metadata } : {};
    const width = row.width !== undefined ? row.width : (meta.width ?? null);
    const height = row.height !== undefined ? row.height : (meta.height ?? null);

    const normalized = {
        ...row,
        metadata: meta,
        width,
        height,
    };

    for (const key of ["duration_ms", "fps", "has_audio", "codec", "thumbnail_url", "aspect_ratio", "sample_rate", "channels"]) {
        if (normalized[key] === undefined && meta[key] !== undefined) {
            normalized[key] = meta[key];
        }
    }

    return normalized;
}

export class MediaRepository {
    constructor(client = null) {
        this.dbClient = client && typeof client.from === "function" ? client : null;
        this.tableName = "media";
    }

    client() {
        return this.dbClient || supabaseAdmin || supabase;
    }

    async findById(id, select = "*") {
        const { data, error } = await this.client().from(this.tableName).select(select).eq("id", id).maybeSingle();
        if (error) throw error;
        return normalizeMediaRow(data);
    }

    async updateFields(id, fields = {}) {
        const metaUpdates = isPlainObject(fields.metadata) ? { ...fields.metadata } : {};
        const dbFields = {};

        for (const [key, value] of Object.entries(fields)) {
            if (key === "metadata") continue;
            if (METADATA_KEYS.has(key)) {
                if (value !== undefined) {
                    metaUpdates[key] = value;
                }
            } else if (DB_MEDIA_COLUMNS.has(key)) {
                dbFields[key] = value;
            }
        }

        const hasMetaPatch = fields.metadata !== undefined || Object.keys(metaUpdates).length > 0;
        if (hasMetaPatch) {
            let existingMeta = {};
            try {
                const existing = await this.findById(id, "metadata, media_type, mime_type");
                if (isPlainObject(existing?.metadata)) {
                    existingMeta = existing.metadata;
                }
                const effectiveType = dbFields.media_type || existing?.media_type;
                const effectiveMime = dbFields.mime_type || existing?.mime_type;
                const isAudio =
                    effectiveType === "audio" ||
                    (typeof effectiveMime === "string" && effectiveMime.toLowerCase().startsWith("audio/"));

                const merged = { ...existingMeta, ...metaUpdates };
                if (isAudio || merged.width === null) {
                    if (!(Number(merged.width) > 0)) delete merged.width;
                }
                if (isAudio || merged.height === null) {
                    if (!(Number(merged.height) > 0)) delete merged.height;
                }
                dbFields.metadata = merged;
            } catch {
                const cleaned = { ...metaUpdates };
                if (cleaned.width === null) delete cleaned.width;
                if (cleaned.height === null) delete cleaned.height;
                dbFields.metadata = cleaned;
            }
        }

        const { data, error } = await this.client().from(this.tableName).update(dbFields).eq("id", id).select().single();
        if (error) throw error;
        return normalizeMediaRow(data);
    }

    async delete(id) {
        const { error } = await this.client().from(this.tableName).delete().eq("id", id);
        if (error) throw error;
    }

    async deleteById(id) {
        return this.delete(id);
    }

    /**
     * Atomically deletes a `public.media` row ONLY when it has zero remaining
     * junction links via the `reap_media_if_orphan` SQL RPC.
     *
     * @param {string} mediaId
     * @returns {Promise<{ deleted: boolean, isOrphan: boolean, remainingLinks: number, storageUrl: string|null }>}
     */
    async reapIfOrphan(mediaId) {
        if (!mediaId) {
            return { deleted: false, isOrphan: false, remainingLinks: 0, storageUrl: null };
        }

        const client = this.client();

        if (typeof client.rpc === "function") {
            const { data, error } = await client.rpc("reap_media_if_orphan", {
                p_media_id: mediaId,
            });
            if (!error && data) {
                const isOrphan = data.is_orphan === true;
                return {
                    deleted: isOrphan,
                    isOrphan,
                    remainingLinks: Number(data.remaining_links || 0),
                    storageUrl: data.storage_url || null,
                };
            }
            if (error) {
                const isMissingFunction =
                    error.code === "42883" ||
                    error.code === "PGRST202" ||
                    (typeof error.message === "string" &&
                        error.message.includes("reap_media_if_orphan") &&
                        (error.message.includes("Could not find the function") ||
                            error.message.includes("does not exist")));
                if (!isMissingFunction) {
                    throw error;
                }
            }
        }

        await this.delete(mediaId);
        return {
            deleted: true,
            isOrphan: true,
            remainingLinks: 0,
            storageUrl: null,
        };
    }

    /**
     * Keyset-paginated list of media rows owned by `userId`.
     * Ordered strictly `create_time DESC, id DESC LIMIT (limit + 1)`.
     *
     * @param {Object} params
     * @param {string} params.userId
     * @param {string|null} [params.projectId=null]
     * @param {string|null} [params.mediaType=null]
     * @param {string|null} [params.status=null]
     * @param {number} [params.limit=20]
     * @param {{ v: 1, t: string, id: string }|null} [params.decodedCursor=null]
     * @returns {Promise<{ items: Object[], hasMore: boolean, nextCursor: string|null }>}
     */
    async listPaginated({
        userId,
        projectId = null,
        mediaType = null,
        status = null,
        limit = 20,
        decodedCursor = null,
    } = {}) {
        if (!userId) {
            return { items: [], hasMore: false, nextCursor: null };
        }

        const safeLimit = Number.isInteger(Number(limit))
            ? Math.max(1, Math.min(100, Number(limit)))
            : 20;

        let query = this.client()
            .from(this.tableName)
            .select("*")
            .eq("user_id", userId);

        if (projectId) {
            query = query.eq("project_id", projectId);
        }
        if (mediaType) {
            query = query.eq("media_type", mediaType);
        }
        if (status) {
            query = query.eq("status", status);
        }
        if (decodedCursor) {
            assertValidTimestampCursor(decodedCursor);
            query = query.or(
                `create_time.lt.${decodedCursor.t},and(create_time.eq.${decodedCursor.t},id.lt.${decodedCursor.id})`
            );
        }

        query = query
            .order("create_time", { ascending: false })
            .order("id", { ascending: false })
            .limit(safeLimit + 1);

        const { data, error } = await query;
        if (error) throw error;

        const rows = (data || []).map(normalizeMediaRow);
        const hasMore = rows.length > safeLimit;
        const items = hasMore ? rows.slice(0, safeLimit) : rows;
        const lastItem = items[items.length - 1] || null;
        const nextCursor =
            hasMore && lastItem?.create_time && lastItem?.id
                ? encodeCursor({ v: 1, t: lastItem.create_time, id: lastItem.id })
                : null;

        return { items, hasMore, nextCursor };
    }

    /**
     * Creates a media record storing universal columns (`user_id`, `media_type`, `mime_type`, `file_size`)
     * and modality-specific attributes (`width`, `height`, `duration_ms`, `fps`, `has_audio`,
     * `codec`, `thumbnail_url`, etc.) inside `metadata` jsonb.
     *
     * @param {string} step_id - "UPLOAD" / "CAE" for init/upload | "CAM", "CAU"... for edits
     */
    async createMedia({
        project_id,
        user_id,
        userId,
        step_id,
        url,
        width,
        height,
        media_type,
        duration_ms,
        fps,
        has_audio,
        codec,
        mime_type,
        file_size,
        thumbnail_url,
        metadata,
        ...extra
    }) {
        const resolvedUserId = user_id !== undefined ? user_id : userId;
        const isAudio =
            media_type === "audio" ||
            (typeof mime_type === "string" && mime_type.toLowerCase().startsWith("audio/"));

        const metaObj = isPlainObject(metadata) ? { ...metadata } : {};

        if (isAudio) {
            if (width != null && Number(width) > 0) metaObj.width = Number(width);
            else delete metaObj.width;
            if (height != null && Number(height) > 0) metaObj.height = Number(height);
            else delete metaObj.height;
        } else {
            metaObj.width = width ? Number(width) : (Number(metaObj.width) > 0 ? Number(metaObj.width) : 1024);
            metaObj.height = height ? Number(height) : (Number(metaObj.height) > 0 ? Number(metaObj.height) : 1024);
        }

        const optionalMeta = { duration_ms, fps, has_audio, codec, thumbnail_url };
        for (const [k, v] of Object.entries(optionalMeta)) {
            if (v !== undefined) metaObj[k] = v;
        }

        const dbExtra = {};
        for (const [k, v] of Object.entries(extra)) {
            if (METADATA_KEYS.has(k)) {
                if (v !== undefined) metaObj[k] = v;
            } else if (DB_MEDIA_COLUMNS.has(k)) {
                dbExtra[k] = v;
            }
        }

        const payload = {
            project_id,
            ...(resolvedUserId !== undefined ? { user_id: resolvedUserId } : {}),
            step_id,
            url,
            ...(media_type !== undefined ? { media_type } : {}),
            ...(mime_type !== undefined ? { mime_type } : {}),
            ...(file_size !== undefined ? { file_size } : {}),
            metadata: metaObj,
            ...dbExtra,
        };

        const { data, error } = await this.client()
            .from(this.tableName)
            .insert(payload)
            .select()
            .single();
        if (error) throw error;
        return normalizeMediaRow(data);
    }

    async findByProject(project_id, limit = 30, offset = 0) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("*")
            .eq("project_id", project_id)
            .order("create_time", { ascending: false })
            .range(offset, offset + limit - 1);
        if (error) throw error;
        return (data || []).map(normalizeMediaRow);
    }

    async findByProjectAll(project_id) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, step_id, url, media_type, mime_type, file_size, metadata, create_time, status, error_message, generation_config")
            .eq("project_id", project_id)
            .order("create_time", { ascending: false });
        if (error) throw error;
        return (data || []).map(normalizeMediaRow);
    }

    async updateMedia(id, fields) {
        return this.updateFields(id, fields);
    }

    async findByUrl(url) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("*")
            .eq("url", url)
            .maybeSingle();
        if (error) throw error;
        return normalizeMediaRow(data);
    }

    /**
     * Fetches multiple media records by their IDs in one query.
     */
    async findByIds(ids) {
        if (!ids || ids.length === 0) return [];
        const { data, error } = await this.client()
            .from(this.tableName)
            .select(
                "id, step_id, url, status, error_message, create_time, media_type, mime_type, file_size, metadata"
            )
            .in("id", ids);
        if (error) throw error;
        return (data || []).map(normalizeMediaRow);
    }

    /**
     * Resolves the user_id that owns the project containing this media.
     * Used for media ownership authorization checks without leaking Supabase into domain services.
     */
    async findOwnerByMediaId(mediaId) {
        if (!mediaId) return null;
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, project:project!project_id(user_id)")
            .eq("id", mediaId)
            .maybeSingle();
        if (error || !data) return null;
        return data.project?.user_id || null;
    }

    /**
     * Paginated media query scoped to a project.
     *
     * @param {string}  projectId
     * @param {Object}  opts
     * @param {number}  [opts.limit=30]
     * @param {number}  [opts.offset=0]
     */
    async findByProjectPaginated(projectId, { limit = 30, offset = 0 } = {}) {
        let query = this.client()
            .from(this.tableName)
            .select("id, url, media_type, mime_type, file_size, metadata, step_id, create_time, generation_config")
            .eq("project_id", projectId)
            .order("create_time", { ascending: false })
            .range(Number(offset), Number(offset) + Number(limit) - 1);
        const { data, error } = await query;
        if (error) throw error;
        return (data || []).map(normalizeMediaRow);
    }

    /**
     * Atomically marks all pending and processing media records matching `mediaIds` as failed.
     * Guaranteed to NEVER overwrite records in terminal statuses ('completed', 'failed', 'success').
     *
     * @param {string[]} mediaIds
     * @param {string} [errorMessage="Generation failed"]
     * @returns {Promise<Array>}
     */
    async failPendingMediaByIds(mediaIds = [], errorMessage = "Generation failed") {
        const ids = Array.isArray(mediaIds) ? [...new Set(mediaIds.filter(Boolean))] : [];
        if (ids.length === 0) return [];

        const { data, error } = await this.client()
            .from(this.tableName)
            .update({
                status: "failed",
                error_message: errorMessage || "Generation failed",
            })
            .in("id", ids)
            .in("status", ["processing", "pending"])
            .select();
        if (error) throw error;
        return (data || []).map(normalizeMediaRow);
    }

    /**
     * Atomically marks a single media record as failed ONLY when it is not already in terminal 'success' status.
     * Prevents late node failures in multi-output / chained DAG workflows from corrupting completed media.
     *
     * @param {string} id
     * @param {string} [errorMessage="Generation failed"]
     * @returns {Promise<Object|null>} Updated media row, or null if row was already 'success' / not found
     */
    async failMediaIfNotSuccess(id, errorMessage = "Generation failed") {
        if (!id) return null;
        const { data, error } = await this.client()
            .from(this.tableName)
            .update({
                status: "failed",
                error_message: errorMessage || "Generation failed",
            })
            .eq("id", id)
            .neq("status", "success")
            .select()
            .maybeSingle();
        if (error) throw error;
        return normalizeMediaRow(data) || null;
    }

    /**
     * Fetches the media record joined with its project owner for fail-closed ownership verification.
     * Propagates database errors to the caller so infrastructure faults never masquerade as missing rows.
     *
     * @param {string} mediaId
     * @returns {Promise<{ id: string, project: { user_id: string|null }|null }|null>}
     */
    async findMediaOwnershipRecord(mediaId) {
        if (!mediaId) return null;
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, project:project!project_id(user_id)")
            .eq("id", mediaId)
            .maybeSingle();
        if (error) throw error;
        return data || null;
    }

    /**
     * Lists lightweight media rows (`id, url, project_id`) for orphan scanning and diagnostics.
     *
     * @param {Object} [options]
     * @param {string|null} [options.projectId=null]
     * @param {number} [options.limit=500]
     * @returns {Promise<Array<{ id: string, url: string|null, project_id: string|null }>>}
     */
    async listAll({ projectId = null, limit = 500 } = {}) {
        let query = this.client()
            .from(this.tableName)
            .select("id, url, project_id");
        if (projectId) {
            query = query.eq("project_id", projectId);
        }
        if (limit) {
            query = query.limit(limit);
        }
        const { data, error } = await query;
        if (error) throw error;
        return data || [];
    }

    /**
     * Finds media placeholders stuck in 'processing' or 'pending' before cutoffIso.
     *
     * @param {string} cutoffIso - ISO 8601 timestamp string
     * @returns {Promise<Array<{ id: string, status: string, create_time: string, project_id: string|null }>>}
     */
    async findStalePlaceholders(cutoffIso) {
        if (!cutoffIso) return [];
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, status, create_time, project_id")
            .in("status", ["processing", "pending"])
            .lt("create_time", cutoffIso);
        if (error) throw error;
        return data || [];
    }

    /**
     * Returns true if the project currently contains any media in an in-flight status.
     *
     * @param {string} projectId
     * @returns {Promise<boolean>}
     */
    async hasInFlightMediaByProjectId(projectId) {
        if (!projectId) return false;
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id")
            .eq("project_id", projectId)
            .in("status", [...MEDIA_IN_FLIGHT_STATUSES])
            .limit(1);
        if (error) throw error;
        return Array.isArray(data) && data.length > 0;
    }
}
