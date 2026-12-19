/**
 * Test-only in-memory store for `AssetMediaRepository`.
 * Strictly guarded by `envConfig.isTest`.
 */
import { randomUUID } from "node:crypto";
import { envConfig } from "#shared";
import { MediaError } from "../../errors.js";
import { normalizeRelationRow, hydrateJoinedMediaRow } from "./assetMediaRowNormalizers.js";

const memoryAssetMedia = [];
let testMemoryEnabled = false;

export function enableTestMemoryFallback() {
    if (!envConfig.isTest) {
        throw new MediaError(
            "MEDIA_FORBIDDEN",
            "AssetMediaRepository in-memory fallback is prohibited outside NODE_ENV=test",
            { statusCode: 403 }
        );
    }
    testMemoryEnabled = true;
}

export function disableTestMemoryFallback() {
    testMemoryEnabled = false;
    memoryAssetMedia.length = 0;
}

export function isTestMemoryEnabled() {
    return testMemoryEnabled;
}

export function clearMemory() {
    memoryAssetMedia.length = 0;
}

export function getMemoryStore() {
    return memoryAssetMedia;
}

function nextMemoryVersion(assetId) {
    let maxVersion = 0;
    for (const item of memoryAssetMedia) {
        if (item.asset_id === assetId) {
            const v = Number(item.version_number || 0);
            if (v > maxVersion) maxVersion = v;
        }
    }
    return maxVersion + 1;
}

export function memoryLinkMedia({
    assetId,
    mediaId,
    role,
    parentMediaId,
    explicitVersion,
    hasExplicitPrimary,
    isPrimary,
    hasExplicitMetadata,
    metadata,
}) {
    const idx = memoryAssetMedia.findIndex(
        (m) => m.asset_id === assetId && m.media_id === mediaId
    );
    if (idx >= 0 && !hasExplicitPrimary) {
        const existing = memoryAssetMedia[idx];
        const preserved = {
            ...existing,
            metadata: hasExplicitMetadata ? metadata : (existing.metadata || {}),
        };
        memoryAssetMedia[idx] = preserved;
        return normalizeRelationRow(preserved);
    }
    if (isPrimary) {
        for (const item of memoryAssetMedia) {
            if (item.asset_id === assetId && item.media_id !== mediaId) {
                item.is_primary = false;
            }
        }
    }
    const existingRow = idx >= 0 ? memoryAssetMedia[idx] : null;
    const row = {
        id: existingRow?.id || randomUUID(),
        asset_id: assetId,
        workflow_id: assetId,
        media_id: mediaId,
        version_number: existingRow?.version_number ?? (explicitVersion ?? nextMemoryVersion(assetId)),
        parent_media_id: parentMediaId ?? existingRow?.parent_media_id ?? null,
        role,
        is_primary: isPrimary,
        metadata: hasExplicitMetadata ? metadata : (existingRow?.metadata || {}),
        created_at: existingRow?.created_at || new Date().toISOString(),
    };
    if (idx >= 0) {
        memoryAssetMedia[idx] = row;
    } else {
        memoryAssetMedia.push(row);
    }
    return normalizeRelationRow(row);
}

export function memoryAttachVersion({ assetId, mediaId, role, parentMediaId, setPrimary, metadata }) {
    const existing = memoryAssetMedia.find(
        (m) => m.asset_id === assetId && m.media_id === mediaId
    );
    if (existing) {
        return normalizeRelationRow({
            ...existing,
            is_existing: true,
        });
    }

    if (setPrimary) {
        for (const item of memoryAssetMedia) {
            if (item.asset_id === assetId) {
                item.is_primary = false;
            }
        }
    }

    const row = {
        id: randomUUID(),
        asset_id: assetId,
        workflow_id: assetId,
        media_id: mediaId,
        version_number: nextMemoryVersion(assetId),
        parent_media_id: parentMediaId,
        role,
        is_primary: setPrimary,
        metadata,
        created_at: new Date().toISOString(),
    };
    memoryAssetMedia.push(row);

    return normalizeRelationRow({
        ...row,
        is_existing: false,
    });
}

export function memorySetPrimaryMedia(assetId, mediaId) {
    let found = null;
    for (const item of memoryAssetMedia) {
        if (item.asset_id === assetId) {
            if (item.media_id === mediaId) {
                item.is_primary = true;
                found = item;
            } else {
                item.is_primary = false;
            }
        }
    }
    if (!found) {
        const newRow = {
            id: randomUUID(),
            asset_id: assetId,
            workflow_id: assetId,
            media_id: mediaId,
            version_number: nextMemoryVersion(assetId),
            parent_media_id: null,
            role: "output",
            is_primary: true,
            metadata: {},
            created_at: new Date().toISOString(),
        };
        memoryAssetMedia.push(newRow);
        return normalizeRelationRow(newRow);
    }
    return normalizeRelationRow({
        asset_id: assetId,
        media_id: mediaId,
        version_number: found.version_number,
        is_primary: true,
    });
}

export function memorySetPrimaryMediaIfNone(assetId, mediaId) {
    const hasPrimary = memoryAssetMedia.some(
        (m) => m.asset_id === assetId && m.is_primary === true
    );
    if (hasPrimary) return false;

    const target = memoryAssetMedia.find(
        (m) => m.asset_id === assetId && m.media_id === mediaId
    );
    if (target) {
        target.is_primary = true;
        return true;
    }
    return false;
}

export function memoryClearPrimaryMedia(assetId) {
    for (const item of memoryAssetMedia) {
        if (item.asset_id === assetId) {
            item.is_primary = false;
        }
    }
}

export function memoryGetPrimaryMedia(assetId) {
    const found = memoryAssetMedia.find(
        (m) => m.asset_id === assetId && m.is_primary === true
    );
    return found ? normalizeRelationRow(found) : null;
}

export function memoryFindVersionsByAsset(assetId) {
    return memoryAssetMedia
        .filter((m) => m.asset_id === assetId)
        .slice()
        .sort((a, b) => Number(a.version_number || 0) - Number(b.version_number || 0))
        .map((row) => hydrateJoinedMediaRow(row));
}

export function memoryFindLatestByAsset(assetId) {
    const matches = memoryAssetMedia
        .filter((m) => m.asset_id === assetId)
        .slice()
        .sort((a, b) => Number(b.version_number || 0) - Number(a.version_number || 0));
    for (const row of matches) {
        const media = Array.isArray(row.media) ? row.media[0] : row.media;
        const url = media?.url || row.url || null;
        if (url) {
            return hydrateJoinedMediaRow(row);
        }
    }
    return null;
}

export function memoryFindRelationByMedia(mediaId) {
    return memoryAssetMedia.find((m) => m.media_id === mediaId) || null;
}

export function memoryFindMediaIdsByAsset(assetId) {
    return [
        ...new Set(
            memoryAssetMedia
                .filter((row) => row.asset_id === assetId)
                .map((row) => row.media_id)
                .filter(Boolean)
        ),
    ];
}

export function memoryFindByAssetIds(ids) {
    return memoryAssetMedia
        .filter((m) => ids.includes(m.asset_id))
        .slice()
        .sort((a, b) => Number(a.version_number || 0) - Number(b.version_number || 0))
        .map((row) => hydrateJoinedMediaRow(row, { includeMediaIdCamel: true }));
}

export function memoryFindRelationsByAssetIds(ids) {
    return memoryAssetMedia
        .filter((m) => ids.includes(m.asset_id))
        .slice()
        .sort((a, b) => Number(a.version_number || 0) - Number(b.version_number || 0))
        .map((r) => normalizeRelationRow({
            id: r.id,
            asset_id: r.asset_id,
            media_id: r.media_id,
            version_number: r.version_number,
            parent_media_id: r.parent_media_id,
            role: r.role,
            is_primary: Boolean(r.is_primary),
            metadata: r.metadata || {},
            created_at: r.created_at,
        }));
}

export function memoryFindMediaStatusesByAssetIds(ids, grouped) {
    const seenByAsset = new Map();
    for (const row of memoryAssetMedia) {
        if (!grouped.has(row.asset_id)) continue;
        let seen = seenByAsset.get(row.asset_id);
        if (!seen) {
            seen = new Set();
            seenByAsset.set(row.asset_id, seen);
        }
        if (seen.has(row.media_id)) continue;
        seen.add(row.media_id);
        grouped.get(row.asset_id).push({
            id: row.media_id,
            status: row.status ?? null,
            url: row.url ?? null,
        });
    }
    return grouped;
}

export function memoryFindByMedia(mediaId) {
    return memoryAssetMedia
        .filter((m) => m.media_id === mediaId)
        .map((r) => normalizeRelationRow({
            id: r.id,
            asset_id: r.asset_id,
            media_id: r.media_id,
            version_number: r.version_number,
            parent_media_id: r.parent_media_id,
            role: r.role,
            is_primary: r.is_primary,
            metadata: r.metadata,
            created_at: r.created_at,
        }));
}

export function memoryIsMediaLinkedToAsset(assetId, mediaId) {
    return memoryAssetMedia.some(
        (m) => m.asset_id === assetId && m.media_id === mediaId
    );
}

export function memoryUnlink({ assetId, mediaId, normalizedRole }) {
    for (let i = memoryAssetMedia.length - 1; i >= 0; i--) {
        const item = memoryAssetMedia[i];
        const matchesAsset = !assetId || item.asset_id === assetId;
        const matchesMedia = !mediaId || item.media_id === mediaId;
        const matchesRole = !normalizedRole || item.role === normalizedRole;
        if (matchesAsset && matchesMedia && matchesRole) {
            memoryAssetMedia.splice(i, 1);
        }
    }
}

export function memoryCountAssetLinksForMedia(mediaId) {
    return memoryAssetMedia.filter((m) => m.media_id === mediaId).length;
}

export function memoryRemoveMatchingLinks({ assetId, mediaId, normalizedRole }) {
    const matchingIndices = [];
    let wasPrimary = false;
    for (let i = 0; i < memoryAssetMedia.length; i++) {
        const m = memoryAssetMedia[i];
        if (
            m.asset_id === assetId &&
            m.media_id === mediaId &&
            (!normalizedRole || m.role === normalizedRole)
        ) {
            matchingIndices.push(i);
            if (m.is_primary) wasPrimary = true;
        }
    }

    for (let i = matchingIndices.length - 1; i >= 0; i--) {
        memoryAssetMedia.splice(matchingIndices[i], 1);
    }

    return { matchedCount: matchingIndices.length, wasPrimary };
}
