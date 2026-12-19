/**
 * Internal helper for System 8: Workspace.
 * Batch-fetches lightweight media status records grouped by workflow ID
 * without importing #generation/tools (preserving Rule R14 DAG).
 *
 * Gracefully degrades to empty arrays for legacy hermetic unit tests whose
 * mock `db` omits `media` / `workflowMedia` repositories.
 */

function normalizeWorkflowId(rawId) {
    return String(rawId || "").replace(/^(?:workflows|assets)\//, "").trim();
}

function normalizeStatusMap(workflowIds, rawResult) {
    const grouped = new Map(workflowIds.map((id) => [id, []]));

    if (rawResult instanceof Map) {
        for (const [wfId, list] of rawResult.entries()) {
            const clean = normalizeWorkflowId(wfId);
            if (!clean) continue;
            grouped.set(clean, Array.isArray(list) ? list : []);
        }
        return grouped;
    }

    if (Array.isArray(rawResult)) {
        for (const row of rawResult) {
            const wfId = normalizeWorkflowId(row?.asset_id || row?.assetId || row?.workflow_id || row?.workflowId);
            if (!wfId) continue;
            if (!grouped.has(wfId)) grouped.set(wfId, []);
            grouped.get(wfId).push(row);
        }
        return grouped;
    }

    if (rawResult && typeof rawResult === "object") {
        for (const [wfId, list] of Object.entries(rawResult)) {
            const clean = normalizeWorkflowId(wfId);
            if (!clean) continue;
            grouped.set(clean, Array.isArray(list) ? list : []);
        }
    }

    return grouped;
}

/**
 * Fetches media status entries grouped by asset/workflow ID in a single query when available.
 *
 * @param {Object} params
 * @param {string[]} [params.assetIds]
 * @param {string[]} [params.workflowIds]
 * @param {Object|null} [params.mediaRepo]
 * @param {Object|null} [params.assetMediaRepo]
 * @param {Object|null} [params.workflowMediaRepo]
 * @returns {Promise<Map<string, Array<{ id?: string, status?: string|null, url?: string|null }>>>}
 */
export async function getMediaStatusesByWorkflowIds({
    assetIds = null,
    workflowIds = [],
    mediaRepo = null,
    assetMediaRepo = null,
    workflowMediaRepo = null,
} = {}) {
    const rawIds = Array.isArray(assetIds) ? assetIds : workflowIds;
    const uniqueIds = [...new Set((rawIds || []).map(normalizeWorkflowId).filter(Boolean))];
    const emptyMap = new Map(uniqueIds.map((id) => [id, []]));
    if (uniqueIds.length === 0) return emptyMap;

    const repo = assetMediaRepo || workflowMediaRepo;

    if (typeof repo?.findMediaStatusesByAssetIds === "function") {
        const res = await repo.findMediaStatusesByAssetIds(uniqueIds);
        return normalizeStatusMap(uniqueIds, res);
    }

    if (typeof repo?.findByAssetIds === "function") {
        const rows = await repo.findByAssetIds(uniqueIds);
        return normalizeStatusMap(uniqueIds, rows);
    }

    if (typeof repo?.findByAsset === "function") {
        const lists = await Promise.all(
            uniqueIds.map(async (id) => {
                const items = await repo.findByAsset(id);
                return [id, Array.isArray(items) ? items : []];
            })
        );
        return new Map(lists);
    }

    if (typeof repo?.findMediaStatusesByWorkflowIds === "function") {
        const res = await repo.findMediaStatusesByWorkflowIds(uniqueIds);
        return normalizeStatusMap(uniqueIds, res);
    }

    if (typeof repo?.findByWorkflowIds === "function") {
        const rows = await repo.findByWorkflowIds(uniqueIds);
        return normalizeStatusMap(uniqueIds, rows);
    }

    if (typeof repo?.findByWorkflow === "function") {
        const lists = await Promise.all(
            uniqueIds.map(async (wfId) => {
                const items = await repo.findByWorkflow(wfId);
                return [wfId, Array.isArray(items) ? items : []];
            })
        );
        return new Map(lists);
    }

    if (typeof mediaRepo?.findMediaStatusesByWorkflowIds === "function") {
        const res = await mediaRepo.findMediaStatusesByWorkflowIds(uniqueIds);
        return normalizeStatusMap(uniqueIds, res);
    }

    if (typeof mediaRepo?.findByWorkflow === "function") {
        const lists = await Promise.all(
            uniqueIds.map(async (wfId) => {
                const items = await mediaRepo.findByWorkflow(wfId);
                return [wfId, Array.isArray(items) ? items : []];
            })
        );
        return new Map(lists);
    }

    return emptyMap;
}
