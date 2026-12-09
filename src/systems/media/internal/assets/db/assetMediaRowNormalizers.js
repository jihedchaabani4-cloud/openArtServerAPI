/**
 * Row normalizers and RPC error classifiers for `public.asset_media` and joined `public.media` rows.
 */

export function isPlainObject(val) {
    return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

export function normalizeMediaRow(row) {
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

export function normalizeRelationRow(row) {
    if (!row || typeof row !== "object") return row;
    const resolvedAssetId = row.asset_id || row.workflow_id || null;
    const meta = isPlainObject(row.metadata) ? row.metadata : {};
    return {
        ...row,
        asset_id: resolvedAssetId,
        workflow_id: resolvedAssetId,
        version_number: row.version_number ?? null,
        parent_media_id: row.parent_media_id ?? null,
        is_primary: Boolean(row.is_primary),
        metadata: meta,
    };
}

export function hydrateJoinedMediaRow(row, { includeMediaIdCamel = false } = {}) {
    const media = Array.isArray(row.media) ? row.media[0] : (row.media || null);
    const mediaMeta = isPlainObject(media?.metadata) ? media.metadata : {};
    const linkMeta = isPlainObject(row.metadata) ? row.metadata : {};
    const mergedMeta = Object.keys(linkMeta).length > 0 ? { ...mediaMeta, ...linkMeta } : mediaMeta;
    const resolvedAssetId = row.asset_id || row.workflow_id || null;
    const resolvedMediaId = media?.id || row.media_id || null;

    return {
        ...(media || {}),
        width: media?.width !== undefined ? media.width : (mediaMeta.width ?? null),
        height: media?.height !== undefined ? media.height : (mediaMeta.height ?? null),
        ...(media?.duration_ms === undefined && mediaMeta.duration_ms !== undefined ? { duration_ms: mediaMeta.duration_ms } : {}),
        ...(media?.fps === undefined && mediaMeta.fps !== undefined ? { fps: mediaMeta.fps } : {}),
        ...(media?.has_audio === undefined && mediaMeta.has_audio !== undefined ? { has_audio: mediaMeta.has_audio } : {}),
        ...(media?.codec === undefined && mediaMeta.codec !== undefined ? { codec: mediaMeta.codec } : {}),
        ...(media?.thumbnail_url === undefined && mediaMeta.thumbnail_url !== undefined ? { thumbnail_url: mediaMeta.thumbnail_url } : {}),
        mediaMetadata: mediaMeta,
        linkMetadata: linkMeta,
        assetMediaMetadata: linkMeta,
        metadata: mergedMeta,
        id: resolvedMediaId,
        ...(row.id !== undefined ? { link_id: row.id } : {}),
        media_id: row.media_id,
        ...(includeMediaIdCamel ? { mediaId: row.media_id } : {}),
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
        is_primary: Boolean(row.is_primary),
        isPrimary: Boolean(row.is_primary),
        created_at: row.created_at ?? null,
        workflow_media_created_at: row.created_at ?? null,
    };
}

export function isMissingRpcError(error, rpcName) {
    if (!error) return false;
    if (error.code === "42883" || error.code === "PGRST202") return true;
    const msg = typeof error.message === "string" ? error.message : "";
    return msg.includes(rpcName) && (msg.includes("Could not find the function") || msg.includes("does not exist"));
}
