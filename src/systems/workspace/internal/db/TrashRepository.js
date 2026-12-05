/**
 * System 8: Workspace — Trash Database Repository (Internal)
 * Scoped persistence for `public.trash` (keyed on `asset_id`).
 */
import { getWorkspaceDbClient } from "./workspaceClient.js";

function cleanAssetId(rawId) {
    return String(rawId || "").replace(/^(?:workflows|assets)\//, "").trim();
}

function normalizeTrashRow(row) {
    if (!row || typeof row !== "object") return row;
    const resolvedAssetId = row.asset_id || row.workflow_id || null;
    return {
        ...row,
        asset_id: resolvedAssetId,
        workflow_id: resolvedAssetId,
    };
}

export class TrashRepository {
    client() {
        return getWorkspaceDbClient();
    }

    /**
     * Inserts a trash row if the asset is not already in trash:
     * INSERT INTO public.trash (asset_id, user_id, deleted_by)
     * VALUES (...) ON CONFLICT (asset_id) DO NOTHING RETURNING *
     *
     * @returns {Promise<Object|null>} The inserted row when newly trashed, or null on conflict.
     */
    async insertIfAbsent({ assetId, workflowId, userId, deletedBy = userId }) {
        const resolvedAssetId = cleanAssetId(assetId || workflowId);
        if (!resolvedAssetId || !userId) return null;

        const { data, error } = await this.client()
            .from("trash")
            .upsert(
                {
                    asset_id: resolvedAssetId,
                    user_id: userId,
                    deleted_by: deletedBy ?? userId,
                },
                { onConflict: "asset_id", ignoreDuplicates: true }
            )
            .select();

        if (error) throw error;
        if (Array.isArray(data) && data.length > 0) {
            return normalizeTrashRow(data[0]);
        }
        return null;
    }

    /**
     * Bulk-inserts trash rows for assets not already in trash:
     * INSERT INTO public.trash (asset_id, user_id, deleted_by)
     * VALUES (...) ON CONFLICT (asset_id) DO NOTHING RETURNING *
     *
     * Existing rows in public.trash are left untouched (preserving original deleted_at).
     * @returns {Promise<Array<Object>>} The newly inserted trash rows.
     */
    async insertManyIfAbsent({ assetIds, workflowIds, userId, deletedBy = userId } = {}) {
        const rawIds = Array.isArray(assetIds) ? assetIds : (Array.isArray(workflowIds) ? workflowIds : []);
        const cleanIds = [...new Set(rawIds.map(cleanAssetId).filter(Boolean))];
        if (!cleanIds.length || !userId) return [];

        const rows = cleanIds.map((id) => ({
            asset_id: id,
            user_id: userId,
            deleted_by: deletedBy ?? userId,
        }));

        const { data, error } = await this.client()
            .from("trash")
            .upsert(rows, { onConflict: "asset_id", ignoreDuplicates: true })
            .select();

        if (error) throw error;
        return Array.isArray(data) ? data.map(normalizeTrashRow) : [];
    }

    /**
     * Returns a Map of asset_id -> { asset_id, workflow_id, deleted_at, deleted_by } for candidate asset IDs.
     */
    async getTrashedDetailsMap({ assetIds = null, workflowIds = null, client = null } = {}) {
        const rawIds = Array.isArray(assetIds) ? assetIds : workflowIds;
        const cleanIds = Array.isArray(rawIds)
            ? [...new Set(rawIds.map(cleanAssetId).filter(Boolean))]
            : null;
        if (!cleanIds || !cleanIds.length) return new Map();

        const dbClient = client || this.client();
        const { data, error } = await dbClient
            .from("trash")
            .select("asset_id, deleted_at, deleted_by")
            .in("asset_id", cleanIds);

        if (error) throw error;
        const map = new Map();
        for (const row of data || []) {
            const normalized = normalizeTrashRow(row);
            if (normalized?.asset_id) {
                map.set(normalized.asset_id, normalized);
            }
        }
        return map;
    }

    async deleteByAssetAndUser(params) {
        return this.deleteByWorkflowAndUser(params);
    }

    /**
     * Deletes a trash row scoped to both asset_id and user_id.
     * @returns {Promise<boolean>} true if a row was deleted, false if 0 rows matched.
     */
    async deleteByWorkflowAndUser({ assetId, workflowId, userId }) {
        const resolvedAssetId = cleanAssetId(assetId || workflowId);
        if (!resolvedAssetId || !userId) return false;

        const { data, error } = await this.client()
            .from("trash")
            .delete()
            .eq("asset_id", resolvedAssetId)
            .eq("user_id", userId)
            .select("id");

        if (error) throw error;
        return Array.isArray(data) && data.length > 0;
    }

    /**
     * Deletes trash rows scoped to user_id, optionally filtered by assetIds/workflowIds.
     * @returns {Promise<Array<string>>} Array of restored asset_ids.
     */
    async deleteManyByUser({ userId, assetIds = null, workflowIds = null, client = null }) {
        if (!userId) return [];

        const rawIds = Array.isArray(assetIds) ? assetIds : workflowIds;
        const cleanIds = Array.isArray(rawIds)
            ? [...new Set(rawIds.map(cleanAssetId).filter(Boolean))]
            : null;

        if (cleanIds && cleanIds.length === 0) return [];

        const dbClient = client || this.client();
        let query = dbClient
            .from("trash")
            .delete()
            .eq("user_id", userId);

        if (cleanIds && cleanIds.length > 0) {
            query = query.in("asset_id", cleanIds);
        }

        const { data, error } = await query.select("asset_id");
        if (error) throw error;
        return (data || []).map((row) => row.asset_id || row.workflow_id).filter(Boolean);
    }

    async listAssetIds(options = {}) {
        return this.listWorkflowIds(options);
    }

    /**
     * Returns trashed asset_ids scoped to assetIds/workflowIds and/or userId.
     */
    async listWorkflowIds({ assetIds = null, workflowIds = null, userId = null, client = null } = {}) {
        const rawIds = Array.isArray(assetIds) ? assetIds : workflowIds;
        const cleanIds = Array.isArray(rawIds)
            ? [...new Set(rawIds.map(cleanAssetId).filter(Boolean))]
            : null;
        if (cleanIds && !cleanIds.length) return [];
        if (!cleanIds && !userId) return [];

        const dbClient = client || this.client();
        let query = dbClient.from("trash").select("asset_id");

        if (cleanIds) {
            query = query.in("asset_id", cleanIds);
        }

        if (userId) {
            query = query.eq("user_id", userId);
        }

        const { data, error } = await query;
        if (error) throw error;
        return (data || []).map((row) => row.asset_id || row.workflow_id).filter(Boolean);
    }

    async findTrashedAssetIds(options = {}) {
        return this.findTrashedWorkflowIds(options);
    }

    /**
     * Returns trashed asset_ids owned by userId, optionally filtered to a candidate list.
     * Always requires userId for tenant isolation.
     */
    async findTrashedWorkflowIds({ userId, assetIds = null, workflowIds = null, client = null } = {}) {
        if (!userId) return [];

        const rawIds = assetIds !== null && assetIds !== undefined ? assetIds : workflowIds;
        if (rawIds !== null && rawIds !== undefined) {
            const cleanIds = Array.isArray(rawIds)
                ? [...new Set(rawIds.map(cleanAssetId).filter(Boolean))]
                : [];
            if (!cleanIds.length) return [];
            return this.listWorkflowIds({ assetIds: cleanIds, userId, client });
        }

        return this.listWorkflowIds({ userId, client });
    }

    async getTrashedAssetIdSet(options = {}) {
        return this.getTrashedWorkflowIdSet(options);
    }

    /**
     * Returns a Set of trashed asset_ids for fast reader exclusion.
     */
    async getTrashedWorkflowIdSet(options = {}) {
        const ids = await this.listWorkflowIds(options);
        return new Set(ids);
    }
}

export const trashRepository = new TrashRepository();
export default trashRepository;
