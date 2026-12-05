import { BaseRepository } from "./BaseRepository.js";
import { trashRepository } from "#workspace/tools";
import { GenerationValidationError, GenerationNotFoundError } from "../errors.js";

const SAFE_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/i;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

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

export class WorkflowRepository extends BaseRepository {
    constructor(client = null) {
        super("assets", client);
    }

    async findById(id, select = "*") {
        const data = await super.findById(id, select);
        return normalizeAssetRow(data);
    }

    async updateFields(id, fields) {
        const data = await super.updateFields(id, fields);
        return normalizeAssetRow(data);
    }

    /**
     * Creates an asset container (one generation output or a standalone upload).
     * Repository-pure: no imports from controller layer.
     * @param {Object} data - asset fields
     * @param {Object} [options] - extra options (e.g., select)
     */
    async createWorkflow(data, options = {}) {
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

    async createAsset(data, options = {}) {
        return this.createWorkflow(data, options);
    }

    async getWorkflow(id) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("*")
            .eq("id", id)
            .maybeSingle();
        if (error) throw error;
        return normalizeAssetRow(data);
    }

    async getAsset(id) {
        return this.getWorkflow(id);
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
        const { data, error } = await query;
        if (error) throw error;
        const rows = (data || []).map(normalizeAssetRow);
        if (!rows.length) {
            return partitioned ? { active: [], trashed: [] } : rows;
        }
        const candidateIds = rows.map((row) => row.id).filter(Boolean);
        let trashedDetailsMap = new Map();
        try {
            trashedDetailsMap = await trashRepository.getTrashedDetailsMap({
                assetIds: candidateIds,
                workflowIds: candidateIds,
            });
        } catch (_err) {
            // Graceful resilience: if trash table query fails (e.g. migration not applied),
            // candidate workflows remain active rather than zeroing out the user's project.
            trashedDetailsMap = new Map();
        }

        if (partitioned) {
            const active = [];
            const trashed = [];
            for (const row of rows) {
                const trashInfo = trashedDetailsMap.get(row.id);
                if (trashInfo) {
                    trashed.push({
                        ...row,
                        deleted_at: trashInfo.deleted_at || null,
                    });
                } else {
                    active.push(row);
                }
            }
            return { active, trashed };
        }

        return trashedDetailsMap.size > 0 ? rows.filter((row) => !trashedDetailsMap.has(row.id)) : rows;
    }

    /**
     * Resolves the primary media URL for a workflow.
     */
    async getPrimaryMediaUrl(workflow_id) {
        const media = await this.getPrimaryMedia(workflow_id);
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

    async #getProjectTrashedWorkflowIdSet(projectIds) {
        const cleanProjectIds = Array.isArray(projectIds) ? projectIds.filter(Boolean) : [];
        if (!cleanProjectIds.length) return new Set();

        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id")
            .in("project_id", cleanProjectIds);
        if (error) throw error;

        const candidateIds = (data || []).map((row) => row.id).filter(Boolean);
        if (!candidateIds.length) return new Set();

        return trashRepository.getTrashedWorkflowIdSet({
            assetIds: candidateIds,
            workflowIds: candidateIds,
            client: this.client(),
        });
    }

    /**
     * Paginated workflow query scoped to multiple project IDs.
     * Returns { workflows, total } for library listing.
     * Used by GenerationService.getUserLibrary.
     */
    async findByProjectsPaginated(projectIds, { limit = 30, offset = 0 } = {}) {
        if (!projectIds || projectIds.length === 0) return { workflows: [], total: 0 };

        const trashedSet = await this.#getProjectTrashedWorkflowIdSet(projectIds);
        const safeTrashedIds = [...trashedSet].map(String).filter((id) => SAFE_ID_RE.test(id));
        const trashedExpr = safeTrashedIds.length > 0 ? `(${safeTrashedIds.join(",")})` : null;

        // Total count
        let countQ = this.client()
            .from(this.tableName)
            .select("id", { count: "exact", head: true })
            .in("project_id", projectIds);
        if (trashedExpr) {
            countQ = countQ.not("id", "in", trashedExpr);
        }
        const { count: total, error: countErr } = await countQ;
        if (countErr) throw countErr;

        // Data page
        let dataQ = this.client()
            .from(this.tableName)
            .select("id, project_id, display_name, favorited, source_type, source_asset_id, metadata, create_time")
            .in("project_id", projectIds);
        if (trashedExpr) {
            dataQ = dataQ.not("id", "in", trashedExpr);
        }
        dataQ = dataQ
            .order("create_time", { ascending: false })
            .range(Number(offset), Number(offset) + Number(limit) - 1);
        const { data: workflows, error: dataErr } = await dataQ;
        if (dataErr) throw dataErr;

        return { workflows: (workflows || []).map(normalizeAssetRow), total: total || 0 };
    }

    /**
     * Finds a single asset by ID, enforcing that it belongs to one of the given projectIds.
     * Ownership-safe single asset lookup.
     * Used by GenerationService.getWorkflowDetail.
     */
    async findByIdInProjects(assetId, projectIds) {
        if (!projectIds || projectIds.length === 0) return null;
        const { data, error } = await this.client()
            .from(this.tableName)
            .select("id, project_id, display_name, favorited, source_type, source_asset_id, metadata, create_time")
            .eq("id", assetId)
            .in("project_id", projectIds)
            .maybeSingle();
        if (error) throw error;
        if (!data) return null;
        const trashedSet = await trashRepository.getTrashedWorkflowIdSet({
            assetIds: [data.id || assetId],
            workflowIds: [data.id || assetId],
            client: this.client(),
        });
        if (trashedSet.has(data.id || assetId)) return null;
        return normalizeAssetRow(data);
    }

    /**
     * Deletes a workflow by ID.
     * Used by GenerationService.deleteGeneration.
     */
    async deleteById(workflowId) {
        const { error } = await this.client()
            .from(this.tableName)
            .delete()
            .eq("id", workflowId);
        if (error) throw error;
    }

    /**
     * Updates a workflow by ID with the provided patch.
     * Used by GenerationService.updateGeneration.
     */
    async updateById(workflowId, patch) {
        const { data, error } = await this.client()
            .from(this.tableName)
            .update(patch)
            .eq("id", workflowId)
            .select()
            .single();
        if (error) throw error;
        return normalizeAssetRow(data);
    }

    /**
     * Updates folder_id for a workflow row strictly scoped by project_id and id.
     * userId and projectId are required.
     * @param {string} workflowId
     * @param {string|null} folderId
     * @param {string} userId
     * @param {string} projectId
     * @returns {Promise<Object>}
     */
    async updateFolderId(workflowId, folderId, userId, projectId) {
        if (!workflowId || !userId || !projectId) {
            throw new GenerationValidationError("workflowId, userId, and projectId are required to update folderId");
        }

        const query = this.client()
            .from(this.tableName)
            .update({ folder_id: folderId, user_id: userId })
            .eq("id", workflowId)
            .eq("project_id", projectId);

        const { data, error } = await query.select().single();
        if (error) {
            if (error.code === "PGRST116") {
                const notFoundErr = new GenerationNotFoundError(`Workflow ${workflowId} not found in project ${projectId}`, {
                    resourceId: workflowId,
                });
                notFoundErr.code = "PGRST116";
                notFoundErr.statusCode = 404;
                notFoundErr.errorCode = "NOT_FOUND";
                throw notFoundErr;
            }
            if (error.code === "23503") {
                const fkErr = new GenerationNotFoundError(`Folder ${folderId} not found in project ${projectId}`, {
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
     * Lists workflow ids in the given folders, scoped to one project.
     * Includes both active and already-trashed workflows so folder deletion
     * can preserve trashed workflows and detach every folder_id before removing folders.
     * FolderService uses this only through WorkflowService.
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
     * Clears folder_id to NULL for the given workflow IDs within a project and folder set.
     * Used during folder deletion after trashing workflows and before deleting folders so
     * workflow_folder_same_project_fk stays satisfied and restored workflows return to project root.
     */
    async clearFolderIds({ assetIds = [], workflowIds = [], folderIds = [], projectId } = {}) {
        const cleanWorkflowIds = [...new Set([...(assetIds || []), ...(workflowIds || [])].filter(Boolean))];
        const cleanFolderIds = [...new Set((folderIds || []).filter(Boolean))];
        if (!projectId || !cleanWorkflowIds.length || !cleanFolderIds.length) {
            return [];
        }

        const { data, error } = await this.client()
            .from(this.tableName)
            .update({ folder_id: null })
            .eq("project_id", projectId)
            .in("id", cleanWorkflowIds)
            .in("folder_id", cleanFolderIds)
            .select("id");

        if (error) throw error;
        return (data || []).map((row) => row.id).filter(Boolean);
    }

    async listProjectAssets(projectId, { folderIds = null, folderIdNull = false, limit = 50, cursor = null } = {}) {
        const trashedSet = await this.#getProjectTrashedWorkflowIdSet([projectId]);
        let query = this.client()
            .from(this.tableName)
            .select("*")
            .eq("project_id", projectId);

        const safeTrashedIds = [...trashedSet].map(String).filter((id) => SAFE_ID_RE.test(id));
        if (safeTrashedIds.length > 0) {
            query = query.not("id", "in", `(${safeTrashedIds.join(",")})`);
        }

        if (folderIdNull) {
            query = query.is("folder_id", null);
        } else if (Array.isArray(folderIds)) {
            query = query.in("folder_id", folderIds);
        }

        if (cursor !== null && cursor !== undefined) {
            if (typeof cursor !== "object" || Array.isArray(cursor)) {
                throw new GenerationValidationError("Invalid cursor format", { field: "cursor" });
            }
            if (cursor.createTime !== undefined || cursor.id !== undefined) {
                const safeTime = typeof cursor.createTime === "string" ? cursor.createTime.trim() : "";
                const safeId = typeof cursor.id === "string" ? cursor.id.trim() : "";
                if (
                    !SAFE_ISO_TIMESTAMP_RE.test(safeTime) ||
                    Number.isNaN(Date.parse(safeTime)) ||
                    !SAFE_ID_RE.test(safeId)
                ) {
                    throw new GenerationValidationError("Invalid cursor format", { field: "cursor" });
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
}
export const workflowRepository = new WorkflowRepository();
