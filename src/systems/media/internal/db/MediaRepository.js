import { supabase, supabaseAdmin } from "./mediaClient.js";
import { createLogger } from "#shared";
import { MEDIA_IN_FLIGHT_STATUSES } from "../services/mediaStatus.js";

const mediaRepositoryLogger = createLogger("media_repository");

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

function isPlainObject(val) {
    return Boolean(val && typeof val === "object" && !Array.isArray(val));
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
     * Creates a media record storing universal columns (`media_type`, `mime_type`, `file_size`)
     * and modality-specific attributes (`width`, `height`, `duration_ms`, `fps`, `has_audio`,
     * `codec`, `thumbnail_url`, etc.) inside `metadata` jsonb.
     *
     * @param {string} step_id - "CAE" for init/upload | "CAM", "CAU"... for edits
     */
    async createMedia({
        project_id,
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

    async findByAsset(asset_id) {
        return this.findByWorkflow(asset_id);
    }

    async findByWorkflow(asset_id) {
        const { data, error } = await this.client()
            .from("asset_media")
            .select(`
                id,
                asset_id,
                media_id,
                version_number,
                parent_media_id,
                role,
                is_primary,
                created_at,
                media:media_id (*)
            `)
            .eq("asset_id", asset_id)
            .order("version_number", { ascending: true });

        if (error) throw error;

        return (data || [])
            .map((row) => {
                const media = Array.isArray(row.media) ? row.media[0] : row.media;
                if (!media) return null;
                const resolvedAssetId = row.asset_id || row.workflow_id || asset_id;
                return {
                    ...normalizeMediaRow(media),
                    asset_id: resolvedAssetId,
                    assetId: resolvedAssetId,
                    workflow_id: resolvedAssetId,
                    workflowId: resolvedAssetId,
                    version_number: row.version_number ?? null,
                    versionNumber: row.version_number ?? null,
                    parent_media_id: row.parent_media_id ?? null,
                    parentMediaId: row.parent_media_id ?? null,
                    role: row.role,
                    mediaRole: row.role,
                    ...(row.is_primary !== undefined ? { is_primary: Boolean(row.is_primary), isPrimary: Boolean(row.is_primary) } : {}),
                    workflow_media_created_at: row.created_at,
                };
            })
            .filter(Boolean);
    }

    async findLatestByAsset(asset_id) {
        return this.findLatestByWorkflow(asset_id);
    }

    async findLatestByWorkflow(asset_id) {
        const { data, error } = await this.client()
            .from("asset_media")
            .select(`
                asset_id,
                version_number,
                parent_media_id,
                role,
                is_primary,
                created_at,
                asset:asset_id (
                    id,
                    display_name,
                    source_type,
                    source_asset_id
                ),
                media:media_id (*)
            `)
            .eq("asset_id", asset_id)
            .order("version_number", { ascending: false });

        if (error) throw error;

        for (const row of data || []) {
            const media = Array.isArray(row.media) ? row.media[0] : row.media;
            if (media && media.url) {
                const resolvedAssetId = row.asset_id || row.workflow_id || asset_id;
                const asset = Array.isArray(row.asset)
                    ? row.asset[0]
                    : (row.asset || (Array.isArray(row.workflow) ? row.workflow[0] : row.workflow));
                const compatWorkflow = asset
                    ? {
                        ...asset,
                        workflow_type: asset.workflow_type || (asset.source_type ? String(asset.source_type).toUpperCase() : null),
                    }
                    : (media.workflow || null);
                return {
                    ...normalizeMediaRow(media),
                    asset_id: resolvedAssetId,
                    assetId: resolvedAssetId,
                    workflow_id: resolvedAssetId,
                    workflowId: resolvedAssetId,
                    version_number: row.version_number ?? null,
                    versionNumber: row.version_number ?? null,
                    parent_media_id: row.parent_media_id ?? null,
                    parentMediaId: row.parent_media_id ?? null,
                    role: row.role,
                    mediaRole: row.role,
                    asset: asset || null,
                    workflow: compatWorkflow,
                };
            }
        }
        return null;
    }

    async findMediaByIdOrAsset(id) {
        return this.findMediaByIdOrWorkflow(id);
    }

    async findMediaByIdOrWorkflow(id) {
        if (!id || typeof id !== "string") return null;
        const { data: byId, error: byIdErr } = await this.client()
            .from(this.tableName)
            .select("*")
            .eq("id", id)
            .not("url", "is", null)
            .limit(1)
            .maybeSingle();

        if (!byIdErr && byId) {
            return normalizeMediaRow(byId);
        }

        try {
            return await this.findLatestByWorkflow(id);
        } catch (error) {
            mediaRepositoryLogger.warn(
                { mediaOrAssetId: id, message: error.message },
                "findMediaByIdOrWorkflow failed"
            );
            return null;
        }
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

    /**
     * Finds media with its generation_config and asset context via `asset_media`.
     */
    async findWithContext(id) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("*")
            .eq("id", id)
            .single();
        if (error) throw error;

        const { data: relRow } = await this.client()
            .from("asset_media")
            .select(`
                asset_id,
                version_number,
                parent_media_id,
                role,
                is_primary,
                asset:asset_id (
                    id, display_name, source_type, source_asset_id
                )
            `)
            .eq("media_id", id)
            .order("created_at", { ascending: true })
            .limit(1)
            .maybeSingle();

        const rawAsset = Array.isArray(relRow?.asset)
            ? relRow.asset[0]
            : (relRow?.asset || (Array.isArray(relRow?.workflow) ? relRow.workflow[0] : relRow?.workflow));
        const resolvedAssetId = relRow?.asset_id || relRow?.workflow_id || null;
        const compatWorkflow = rawAsset
            ? {
                ...rawAsset,
                workflow_type: rawAsset.workflow_type || (rawAsset.source_type ? String(rawAsset.source_type).toUpperCase() : null),
            }
            : null;
        return {
            ...normalizeMediaRow(data),
            asset_id: resolvedAssetId,
            workflow_id: resolvedAssetId,
            version_number: relRow?.version_number ?? null,
            parent_media_id: relRow?.parent_media_id ?? null,
            role: relRow?.role || null,
            asset: rawAsset || null,
            workflow: compatWorkflow,
        };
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

    async _countJunctionLinks(client, tableName, mediaId) {
        const { count, error } = await client
            .from(tableName)
            .select("media_id", { count: "exact", head: true })
            .eq("media_id", mediaId);
        if (error) {
            if (error.code === "42P01" || String(error.message || "").includes("does not exist")) {
                return 0;
            }
            throw error;
        }
        return Number(count || 0);
    }

    /**
     * Unlinks a media record from `asset_media` (when assetId is provided) and deletes
     * the public.media row ONLY when zero links remain across ALL 3 junction tables
     * (`asset_media`, `character_media`, `element_media`).
     *
     * Prefers the atomic 3-table SQL RPC `unlink_asset_media_and_reap_orphan` when
     * `assetId` and `client.rpc` are available.
     *
     * @param {string} mediaId
     * @param {string|null} assetId
     * @returns {Promise<{ deleted: boolean, unlinked: boolean, remainingLinks: number, storageUrl?: string|null }>}
     */
    async deleteByIdAndAsset(mediaId, assetId) {
        return this.deleteByIdAndWorkflow(mediaId, assetId);
    }

    async deleteByIdAndWorkflow(mediaId, assetId) {
        const client = this.client();

        if (assetId && typeof client.rpc === "function") {
            const { data, error } = await client.rpc("unlink_asset_media_and_reap_orphan", {
                p_asset_id: assetId,
                p_media_id: mediaId,
                p_role: null,
            });
            if (!error && data) {
                return {
                    deleted: data.is_orphan === true,
                    unlinked: data.unlinked === true,
                    remainingLinks: Number(data.remaining_links || 0),
                    storageUrl: data.storage_url || null,
                };
            }
            if (error) {
                const isMissingFunction =
                    error.code === "42883" ||
                    error.code === "PGRST202" ||
                    (typeof error.message === "string" &&
                        error.message.includes("unlink_asset_media_and_reap_orphan") &&
                        (error.message.includes("Could not find the function") || error.message.includes("does not exist")));
                if (!isMissingFunction) {
                    throw error;
                }
            }
        }

        if (assetId) {
            const { error: unlinkErr } = await client
                .from("asset_media")
                .delete()
                .eq("asset_id", assetId)
                .eq("media_id", mediaId);
            if (unlinkErr) throw unlinkErr;
        }

        const [assetLinks, charLinks, elemLinks] = await Promise.all([
            this._countJunctionLinks(client, "asset_media", mediaId),
            this._countJunctionLinks(client, "character_media", mediaId),
            this._countJunctionLinks(client, "element_media", mediaId),
        ]);
        const remainingLinks = assetLinks + charLinks + elemLinks;

        if (remainingLinks > 0) {
            return {
                deleted: false,
                unlinked: Boolean(assetId),
                remainingLinks,
            };
        }

        const { error } = await client
            .from(this.tableName)
            .delete()
            .eq("id", mediaId);
        if (error) throw error;

        return {
            deleted: true,
            unlinked: Boolean(assetId),
            remainingLinks: 0,
        };
    }

    /**
     * Fetches multiple media records by their IDs in one query.
     * Used by GenerationService to resolve primary media for a batch of workflows.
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
     * Used by GenerationService.getAssets.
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

    async failPendingMediaByAsset(asset_id, errorMessage = null) {
        return this.failPendingMediaByWorkflow(asset_id, errorMessage);
    }

    /**
     * Atomically marks all pending and processing media records for a given asset as failed.
     * Guaranteed to NEVER overwrite records in terminal statuses ('completed', 'failed', 'success').
     * @param {string} asset_id
     * @param {string} [errorMessage]
     * @returns {Promise<Array>}
     */
    async failPendingMediaByWorkflow(asset_id, errorMessage = null) {
        if (!asset_id) return [];
        const { data: links, error: linkErr } = await this.client()
            .from("asset_media")
            .select("media_id")
            .eq("asset_id", asset_id);
        if (linkErr) throw linkErr;

        const mediaIds = [...new Set((links || []).map((row) => row.media_id).filter(Boolean))];
        if (mediaIds.length === 0) return [];

        const { data, error } = await this.client()
            .from(this.tableName)
            .update({
                status: "failed",
                error_message: errorMessage || "Generation failed",
            })
            .in("id", mediaIds)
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

    async findMediaStatusesByAssetIds(assetIds = []) {
        return this.findMediaStatusesByWorkflowIds(assetIds);
    }

    /**
     * Batch-fetches lightweight media status records grouped by asset ID in a single query.
     *
     * @param {string[]} assetIds
     * @returns {Promise<Map<string, Array<{ id: string, status: string|null, url: string|null }>>>}
     */
    async findMediaStatusesByWorkflowIds(assetIds = []) {
        const ids = Array.isArray(assetIds) ? [...new Set(assetIds.filter(Boolean))] : [];
        const grouped = new Map(ids.map((id) => [id, []]));
        if (ids.length === 0) return grouped;

        const { data, error } = await this.client()
            .from("asset_media")
            .select("asset_id, media_id, media:media_id (id, status, url)")
            .in("asset_id", ids);
        if (error) throw error;

        const seenByAsset = new Map();
        for (const row of data || []) {
            const media = Array.isArray(row.media) ? row.media[0] : row.media;
            if (!media) continue;
            const resolvedAssetId = row.asset_id || row.workflow_id;
            const mediaId = media.id || row.media_id;
            if (!resolvedAssetId || !mediaId) continue;

            if (!grouped.has(resolvedAssetId)) grouped.set(resolvedAssetId, []);
            let seen = seenByAsset.get(resolvedAssetId);
            if (!seen) {
                seen = new Set();
                seenByAsset.set(resolvedAssetId, seen);
            }
            if (seen.has(mediaId)) continue;
            seen.add(mediaId);

            grouped.get(resolvedAssetId).push({
                id: mediaId,
                status: media.status ?? null,
                url: media.url ?? null,
            });
        }

        return grouped;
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


