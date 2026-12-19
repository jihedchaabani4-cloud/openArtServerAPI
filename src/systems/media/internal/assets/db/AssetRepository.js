/**
 * System 4: Media & Storage — Assets Repository (Internal)
 * Exclusive owner of `public.assets`.
 */
import { encodeCursor } from "#shared";
import { supabase, supabaseAdmin } from "./assetClient.js";
import { MediaValidationError, MediaNotFoundError } from "../../errors.js";

const SAFE_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/i;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
        throw new MediaValidationError("Invalid pagination cursor.", { field: "cursor" });
    }
}

function normalizeSourceType(raw) {
    const normalized = String(raw || "").trim().toLowerCase();
    if (normalized === "upload") return "upload";
    return "generation";
}

const LEGACY_SHEET_TYPES = new Set(["CHARACTER_SHEET", "ELEMENT_SHEET", "CHARACTER"]);

function normalizeAssetRow(row) {
    if (!row || typeof row !== "object") return row;
    const rawLegacyType = !row.source_type && row.workflow_type
        ? String(row.workflow_type).trim().toUpperCase()
        : null;
    const isLegacySheet = Boolean(rawLegacyType && LEGACY_SHEET_TYPES.has(rawLegacyType));
    const hasSource = row.source_type !== undefined || row.workflow_type !== undefined;
    const sourceType = hasSource ? normalizeSourceType(row.source_type || row.workflow_type) : undefined;
    return {
        ...row,
        ...(row.id ? { asset_id: row.asset_id ?? row.id, workflow_id: row.workflow_id ?? row.id } : {}),
        ...(sourceType !== undefined
            ? {
                source_type: sourceType,
                workflow_type: isLegacySheet ? rawLegacyType : sourceType.toUpperCase(),
            }
            : {}),
        ...(row.source_asset_id !== undefined ? { source_asset_id: row.source_asset_id } : {}),
        ...(row.metadata !== undefined
            ? { metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {} }
            : {}),
    };
}

export class AssetRepository {
    constructor(client = null) {
        this.tableName = "assets";
        this.dbClient = client && typeof client.from === "function" ? client : null;
    }

    client() {
        return this.dbClient || supabaseAdmin || supabase;
    }

    async findById(id, select = "*") {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select(select)
            .eq("id", id)
            .maybeSingle();
        if (error) throw error;
        return normalizeAssetRow(data);
    }

    async updateFields(id, fields) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .update(fields)
            .eq("id", id)
            .select()
            .single();
        if (error) throw error;
        return normalizeAssetRow(data);
    }

    /**
     * Creates an asset container (one generation output or a standalone upload).
     * Repository-pure: no imports from controller layer.
     * @param {Object} data - asset fields
     * @param {Object} [options] - extra options (e.g., select)
     */
    async createAsset(data, options = {}) {
        const {
            project_id,
            display_name,
            source_type,
            sourceType,
            workflow_type,
            workflowType,
            source_asset_id,
            sourceAssetId,
            metadata,
        } = data || {};

        const resolvedSourceType = normalizeSourceType(
            source_type || sourceType || workflow_type || workflowType
        );

        const newAsset = {
            project_id:   project_id   || null,
            display_name: display_name || "Untitled Asset",
            source_type:  resolvedSourceType,
        };

        if (data?.id) newAsset.id = data.id;
        if (data?.folder_id !== undefined) newAsset.folder_id = data.folder_id || null;
        if (data?.user_id) newAsset.user_id = data.user_id;
        const resolvedSourceAssetId = source_asset_id !== undefined ? source_asset_id : sourceAssetId;
        if (resolvedSourceAssetId !== undefined) newAsset.source_asset_id = resolvedSourceAssetId || null;
        if (metadata !== undefined && metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)) {
            newAsset.metadata = metadata;
        }

        const { select = "*" } = options;

        const { data: created, error } = await this.client()
            .from(this.tableName)
            .insert(newAsset)
            .select(select)
            .single();

        if (error) throw error;
        return normalizeAssetRow(created);
    }

    async findOwnershipByIds(ids = []) {
        const cleanIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
        if (!cleanIds.length) return [];
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, project:project!project_id(user_id)")
            .in("id", cleanIds);
        if (error) throw error;
        return data || [];
    }

    async findOwnershipById(id) {
        if (!id) return null;
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, project:project!project_id(user_id)")
            .eq("id", id)
            .maybeSingle();
        if (error) throw error;
        return data || null;
    }

    async findFavoritedByIds(ids = []) {
        const cleanIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
        if (!cleanIds.length) return [];
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, favorited")
            .in("id", cleanIds);
        if (error) throw error;
        return data || [];
    }

    async bulkUpdateFavorited(ids = [], favorited = false) {
        const cleanIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
        if (!cleanIds.length) return [];
        const { data, error } = await this.client()
            .from(this.tableName)
            .update({ favorited: Boolean(favorited) })
            .in("id", cleanIds)
            .select("id, favorited");
        if (error) throw error;
        return data || [];
    }

    /**
     * Sets the primary media via asset_media.is_primary using set_asset_primary_media RPC.
     */
    async updatePrimaryMedia(asset_id, media_id) {
        if (!asset_id) return;
        if (media_id) {
            const client = this.client();
            // Preferred atomic path: RPC in single transaction with row locking
            if (typeof client.rpc === "function") {
                try {
                    const { data, error } = await client.rpc("set_asset_primary_media", {
                        p_asset_id: asset_id,
                        p_media_id: media_id,
                    });
                    if (!error && data) return data;
                } catch (_) {}
            }

            // Correct sequential fallback: CLEAR PREVIOUS FIRST, SET NEW SECOND
            await client
                .from("asset_media")
                .update({ is_primary: false })
                .eq("asset_id", asset_id)
                .eq("is_primary", true)
                .neq("media_id", media_id);

            const { error: relErr } = await client
                .from("asset_media")
                .update({ is_primary: true })
                .eq("asset_id", asset_id)
                .eq("media_id", media_id);
            if (relErr) {
                await client
                    .from("asset_media")
                    .upsert({ asset_id, media_id, role: "output", is_primary: true }, { onConflict: "asset_id,media_id" });
            }
        } else {
            await this.client()
                .from("asset_media")
                .update({ is_primary: false })
                .eq("asset_id", asset_id)
                .eq("is_primary", true);
        }
    }

    async findByProject(project_id, options = {}) {
        const { select = "*", order = { column: "create_time", ascending: false }, partitioned = false } = options;
        let query = this.client().from(this.tableName).select(select);
        if (order) query = query.order(order.column, { ascending: order.ascending });
        query = query.eq("project_id", project_id);
        if (!partitioned) {
            query = query.is("deleted_at", null);
        }
        const { data, error } = await query;
        if (error) throw error;
        const rows = (data || []).map(normalizeAssetRow);
        if (!partitioned) {
            return rows;
        }
        const active = [];
        const trashed = [];
        for (const row of rows) {
            if (row.deleted_at) {
                trashed.push(row);
            } else {
                active.push(row);
            }
        }
        return { active, trashed };
    }

    /**
     * Resolves the primary media URL for an asset.
     */
    async getPrimaryMediaUrl(asset_id) {
        const media = await this.getPrimaryMedia(asset_id);
        return media?.url || null;
    }

    async conditionalRestorePrimaryMedia({ assetId, workflowId, expectedPrimaryMediaId, restorePrimaryMediaId }) {
        const targetId = assetId || workflowId;
        if (!targetId || !expectedPrimaryMediaId) return { updated: false };
        const current = await this.getPrimaryMedia(targetId);
        if (!current || current.id !== expectedPrimaryMediaId) {
            return { assetId: targetId, workflowId: targetId, updated: false, data: [] };
        }
        await this.updatePrimaryMedia(targetId, restorePrimaryMediaId || null);
        return {
            assetId: targetId,
            workflowId: targetId,
            updated: true,
            data: [{ id: targetId, primary_media_id: restorePrimaryMediaId || null }],
        };
    }

    /**
     * Resolves the primary media for an asset via asset_media.is_primary.
     */
    async getPrimaryMedia(asset_id) {
        if (!asset_id) return null;

        const { data: relationRow, error: relationErr } = await this.client()
            .from("asset_media")
            .select(`
                asset_id,
                media_id,
                version_number,
                parent_media_id,
                role,
                created_at,
                is_primary,
                metadata,
                media:media_id (id, url)
            `)
            .eq("asset_id", asset_id)
            .eq("is_primary", true)
            .limit(1)
            .maybeSingle();

        if (!relationErr && relationRow?.media) {
            const relationMedia = Array.isArray(relationRow.media) ? relationRow.media[0] : relationRow.media;
            if (relationMedia) {
                return {
                    ...relationMedia,
                    asset_id,
                    assetId: asset_id,
                    workflow_id: asset_id,
                    workflowId: asset_id,
                    version_number: relationRow.version_number ?? null,
                    versionNumber: relationRow.version_number ?? null,
                    parent_media_id: relationRow.parent_media_id ?? null,
                    parentMediaId: relationRow.parent_media_id ?? null,
                    role: relationRow.role,
                    mediaRole: relationRow.role,
                    is_primary: true,
                    isPrimary: true,
                };
            }
        }

        return null;
    }

    /**
     * Paginated active asset query scoped to multiple project IDs.
     * Returns { workflows, total } for library listing.
     */
    async findByProjectsPaginated(projectIds, { limit = 30, offset = 0 } = {}) {
        if (!projectIds || projectIds.length === 0) return { workflows: [], total: 0 };

        const { count: total, error: countErr } = await this.client()
            .from(this.tableName)
            .select("id", { count: "exact", head: true })
            .in("project_id", projectIds)
            .is("deleted_at", null);
        if (countErr) throw countErr;

        const { data: rows, error: dataErr } = await this.client()
            .from(this.tableName)
            .select("id, project_id, display_name, favorited, source_type, source_asset_id, metadata, create_time")
            .in("project_id", projectIds)
            .is("deleted_at", null)
            .order("create_time", { ascending: false })
            .range(Number(offset), Number(offset) + Number(limit) - 1);
        if (dataErr) throw dataErr;

        return { workflows: (rows || []).map(normalizeAssetRow), total: total || 0 };
    }

    /**
     * Finds a single active asset by ID, enforcing that it belongs to one of the given projectIds.
     */
    async findByIdInProjects(assetId, projectIds) {
        if (!projectIds || projectIds.length === 0) return null;
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, project_id, display_name, favorited, source_type, source_asset_id, metadata, create_time")
            .eq("id", assetId)
            .in("project_id", projectIds)
            .is("deleted_at", null)
            .maybeSingle();
        if (error) throw error;
        if (!data) return null;
        return normalizeAssetRow(data);
    }

    /**
     * Deletes an asset by ID.
     */
    async deleteById(assetId) {
        const { error } = await this.client()
            .from(this.tableName)
            .delete()
            .eq("id", assetId);
        if (error) throw error;
    }

    /**
     * Updates an asset by ID with the provided patch.
     */
    async updateById(assetId, patch) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .update(patch)
            .eq("id", assetId)
            .select()
            .single();
        if (error) throw error;
        return normalizeAssetRow(data);
    }

    /**
     * Updates folder_id for an asset row strictly scoped by project_id and id.
     * userId and projectId are required.
     */
    async updateFolderId(assetId, folderId, userId, projectId) {
        if (!assetId || !userId || !projectId) {
            throw new MediaValidationError("assetId, userId, and projectId are required to update folderId");
        }

        const query = this.client()
            .from(this.tableName)
            .update({ folder_id: folderId, user_id: userId })
            .eq("id", assetId)
            .eq("project_id", projectId);

        const { data, error } = await query.select().single();
        if (error) {
            if (error.code === "PGRST116") {
                const notFoundErr = new MediaNotFoundError(`Asset ${assetId} not found in project ${projectId}`, {
                    resourceId: assetId,
                });
                notFoundErr.code = "PGRST116";
                notFoundErr.statusCode = 404;
                notFoundErr.errorCode = "NOT_FOUND";
                throw notFoundErr;
            }
            if (error.code === "23503") {
                const fkErr = new MediaNotFoundError(`Folder ${folderId} not found in project ${projectId}`, {
                    resourceId: folderId,
                });
                fkErr.code = "23503";
                fkErr.statusCode = 404;
                fkErr.errorCode = "NOT_FOUND";
                throw fkErr;
            }
            throw error;
        }
        return normalizeAssetRow(data);
    }

    /**
     * Lists asset ids in the given folders, scoped to one project.
     * Includes both active and already-trashed assets so folder deletion
     * can preserve trashed assets and detach every folder_id before removing folders.
     */
    async listIdsByFolderIds({ folderIds, projectId, userId } = {}) {
        if (!projectId || !userId || !Array.isArray(folderIds) || folderIds.length === 0) {
            return [];
        }

        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id")
            .eq("project_id", projectId)
            .in("folder_id", folderIds);

        if (error) throw error;
        return (data || []).map((row) => row.id).filter(Boolean);
    }

    /**
     * Clears folder_id to NULL for the given asset IDs within a project and folder set.
     */
    async clearFolderIds({ assetIds = [], workflowIds = [], folderIds = [], projectId } = {}) {
        const cleanIds = [...new Set([...(assetIds || []), ...(workflowIds || [])].filter(Boolean))];
        const cleanFolderIds = [...new Set((folderIds || []).filter(Boolean))];
        if (!projectId || !cleanIds.length || !cleanFolderIds.length) {
            return [];
        }

        const { data, error } = await this.client()
            .from(this.tableName)
            .update({ folder_id: null })
            .eq("project_id", projectId)
            .in("id", cleanIds)
            .in("folder_id", cleanFolderIds)
            .select("id");

        if (error) throw error;
        return (data || []).map((row) => row.id).filter(Boolean);
    }

    /**
     * Returns a map of folderId -> direct active (non-trashed) asset count for all folders in a project.
     */
    async countAssetsByFolder(projectId) {
        if (!projectId) return {};

        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, folder_id")
            .eq("project_id", projectId)
            .not("folder_id", "is", null)
            .is("deleted_at", null);

        if (error) throw error;

        const counts = {};
        for (const row of data || []) {
            if (row.folder_id) {
                counts[row.folder_id] = (counts[row.folder_id] || 0) + 1;
            }
        }
        return counts;
    }

    /**
     * Returns a map of folderId -> direct active (non-trashed) asset count for the specified folder IDs.
     */
    async countAssetsByFolderIds(folderIds = [], userId = null) {
        const cleanIds = [...new Set((Array.isArray(folderIds) ? folderIds : []).filter(Boolean))];
        if (cleanIds.length === 0) return {};

        let query = this.client()
            .from(this.tableName)
            .select("id, folder_id")
            .in("folder_id", cleanIds)
            .is("deleted_at", null);

        if (userId) {
            query = query.eq("user_id", userId);
        }

        const { data, error } = await query;
        if (error) throw error;

        const counts = {};
        for (const row of data || []) {
            if (row.folder_id) {
                counts[row.folder_id] = (counts[row.folder_id] || 0) + 1;
            }
        }
        return counts;
    }

    /**
     * Counts assets directly assigned to the given folderId (including trashed assets).
     */
    async countAssetsIn(folderId, userId = null) {
        if (!folderId) return 0;
        let query = this.client()
            .from(this.tableName)
            .select("id", { count: "exact", head: true })
            .eq("folder_id", folderId);

        if (userId) {
            query = query.eq("user_id", userId);
        }

        const { count, error } = await query;
        if (error) throw error;
        return count || 0;
    }

    async listProjectAssets(projectId, { folderIds = null, folderIdNull = false, limit = 50, cursor = null } = {}) {
        let query = this.client()
            .from(this.tableName)
            .select("*")
            .eq("project_id", projectId)
            .is("deleted_at", null);

        if (folderIdNull) {
            query = query.is("folder_id", null);
        } else if (Array.isArray(folderIds)) {
            query = query.in("folder_id", folderIds);
        }

        if (cursor !== null && cursor !== undefined) {
            if (typeof cursor !== "object" || Array.isArray(cursor)) {
                throw new MediaValidationError("Invalid cursor format", { field: "cursor" });
            }
            if (cursor.createTime !== undefined || cursor.id !== undefined) {
                const safeTime = typeof cursor.createTime === "string" ? cursor.createTime.trim() : "";
                const safeId = typeof cursor.id === "string" ? cursor.id.trim() : "";
                if (
                    !SAFE_ISO_TIMESTAMP_RE.test(safeTime) ||
                    Number.isNaN(Date.parse(safeTime)) ||
                    !SAFE_ID_RE.test(safeId)
                ) {
                    throw new MediaValidationError("Invalid cursor format", { field: "cursor" });
                }
                query = query.or(`create_time.lt.${safeTime},and(create_time.eq.${safeTime},id.lt.${safeId})`);
            }
        }

        query = query
            .order("create_time", { ascending: false })
            .order("id", { ascending: false })
            .limit(limit + 1);

        const { data, error } = await query;
        if (error) throw error;
        return (data || []).map(normalizeAssetRow);
    }

    // ── Soft-Delete Lifecycle (public.assets.deleted_at) ───────────────────────

    async softDeleteAssets({ assetIds = null, workflowIds = null, userId = null } = {}) {
        const rawIds = Array.isArray(assetIds)
            ? assetIds
            : (Array.isArray(workflowIds) ? workflowIds : []);
        const cleanIds = [...new Set(rawIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))];
        if (!cleanIds.length) return [];

        let query = this.client()
            .from(this.tableName)
            .update({ deleted_at: new Date().toISOString() })
            .in("id", cleanIds)
            .is("deleted_at", null);

        if (userId) {
            query = query.eq("user_id", userId);
        }

        const { data, error } = await query.select("id, deleted_at, project_id, user_id");
        if (error) throw error;
        return (data || []).map((row) => ({
            ...row,
            asset_id: row.id,
            workflow_id: row.id,
        }));
    }

    async softDeleteAsset({ assetId = null, workflowId = null, userId = null } = {}) {
        const targetId = typeof (assetId || workflowId) === "string" ? (assetId || workflowId).trim() : "";
        if (!targetId) return null;
        const rows = await this.softDeleteAssets({ assetIds: [targetId], userId });
        return rows[0] || null;
    }

    async restoreAsset({ assetId = null, workflowId = null, userId } = {}) {
        const targetId = typeof (assetId || workflowId) === "string" ? (assetId || workflowId).trim() : "";
        if (!targetId || !userId) return null;

        const { data, error } = await this.client()
            .from(this.tableName)
            .update({ deleted_at: null })
            .eq("id", targetId)
            .eq("user_id", userId)
            .not("deleted_at", "is", null)
            .select("id")
            .maybeSingle();
        if (error) throw error;
        return data ? { ...data, asset_id: data.id, workflow_id: data.id } : null;
    }

    async restoreAssets({ assetIds = null, workflowIds = null, userId } = {}) {
        if (!userId) return [];
        const rawIds = Array.isArray(assetIds)
            ? assetIds
            : (Array.isArray(workflowIds) ? workflowIds : null);

        let query = this.client()
            .from(this.tableName)
            .update({ deleted_at: null })
            .eq("user_id", userId)
            .not("deleted_at", "is", null);

        if (Array.isArray(rawIds)) {
            const cleanIds = [...new Set(rawIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))];
            if (!cleanIds.length) return [];
            query = query.in("id", cleanIds);
        }

        const { data, error } = await query.select("id");
        if (error) throw error;
        return (data || []).map((row) => row.id).filter(Boolean);
    }

    async findTrashedAssetIds({ assetIds = null, workflowIds = null, userId = null } = {}) {
        const rawIds = Array.isArray(assetIds)
            ? assetIds
            : (Array.isArray(workflowIds) ? workflowIds : null);

        let query = this.client()
            .from(this.tableName)
            .select("id")
            .not("deleted_at", "is", null);

        if (userId) {
            query = query.eq("user_id", userId);
        }
        if (Array.isArray(rawIds)) {
            const cleanIds = [...new Set(rawIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))];
            if (!cleanIds.length) return [];
            query = query.in("id", cleanIds);
        }

        const { data, error } = await query;
        if (error) throw error;
        return (data || []).map((row) => row.id).filter(Boolean);
    }

    /**
     * Keyset-paginated active assets (`deleted_at IS NULL`) owned by `userId`.
     * Ordered strictly `create_time DESC, id DESC LIMIT (limit + 1)`.
     * Supports `folderId === "none"` (`folder_id IS NULL`), `folderIds` array (descendants),
     * `sourceType`, `favorited`, and `mediaId` lookup.
     *
     * @param {Object} params
     * @returns {Promise<{ items: Object[], hasMore: boolean, nextCursor: string|null }>}
     */
    async listPaginated({
        userId,
        projectId = null,
        folderId = undefined,
        folderIds = null,
        sourceType = null,
        favorited = undefined,
        mediaId = null,
        assetIds = null,
        limit = 20,
        decodedCursor = null,
    } = {}) {
        if (!userId) {
            return { items: [], hasMore: false, nextCursor: null };
        }

        const safeLimit = Number.isInteger(Number(limit))
            ? Math.max(1, Math.min(100, Number(limit)))
            : 20;

        let filterAssetIds = Array.isArray(assetIds) ? [...new Set(assetIds.filter(Boolean))] : null;
        if (Array.isArray(assetIds) && filterAssetIds.length === 0) {
            return { items: [], hasMore: false, nextCursor: null };
        }

        if (mediaId && filterAssetIds === null) {
            const { data: linkRows, error: linkErr } = await this.client()
                .from("asset_media")
                .select("asset_id")
                .eq("media_id", mediaId);
            if (linkErr) throw linkErr;
            filterAssetIds = [...new Set((linkRows || []).map((r) => r.asset_id).filter(Boolean))];
            if (filterAssetIds.length === 0) {
                return { items: [], hasMore: false, nextCursor: null };
            }
        }

        if (Array.isArray(folderIds) && folderIds.length === 0) {
            return { items: [], hasMore: false, nextCursor: null };
        }

        let query = this.client()
            .from(this.tableName)
            .select("*")
            .eq("user_id", userId)
            .is("deleted_at", null);

        if (projectId) {
            query = query.eq("project_id", projectId);
        }

        if (Array.isArray(folderIds)) {
            query = query.in("folder_id", folderIds);
        } else if (folderId === "none" || folderId === null) {
            query = query.is("folder_id", null);
        } else if (typeof folderId === "string" && folderId.trim() !== "") {
            query = query.eq("folder_id", folderId.trim());
        }

        if (sourceType) {
            query = query.eq("source_type", sourceType);
        }

        if (typeof favorited === "boolean") {
            query = query.eq("favorited", favorited);
        }

        if (filterAssetIds !== null) {
            query = query.in("id", filterAssetIds);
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

        const rows = (data || []).map(normalizeAssetRow);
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
     * Keyset-paginated trashed assets (`deleted_at IS NOT NULL`) owned by `userId`.
     * Ordered strictly `deleted_at DESC, id DESC LIMIT (limit + 1)`.
     *
     * @param {Object} params
     * @returns {Promise<{ items: Object[], hasMore: boolean, nextCursor: string|null }>}
     */
    async listTrashedPaginated({
        userId,
        projectId = null,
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
            .eq("user_id", userId)
            .not("deleted_at", "is", null);

        if (projectId) {
            query = query.eq("project_id", projectId);
        }

        if (decodedCursor) {
            assertValidTimestampCursor(decodedCursor);
            query = query.or(
                `deleted_at.lt.${decodedCursor.t},and(deleted_at.eq.${decodedCursor.t},id.lt.${decodedCursor.id})`
            );
        }

        query = query
            .order("deleted_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(safeLimit + 1);

        const { data, error } = await query;
        if (error) throw error;

        const rows = (data || []).map(normalizeAssetRow);
        const hasMore = rows.length > safeLimit;
        const items = hasMore ? rows.slice(0, safeLimit) : rows;
        const lastItem = items[items.length - 1] || null;
        const nextCursor =
            hasMore && lastItem?.deleted_at && lastItem?.id
                ? encodeCursor({ v: 1, t: lastItem.deleted_at, id: lastItem.id })
                : null;

        return { items, hasMore, nextCursor };
    }
}
