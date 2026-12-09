/**
 * Assets Peer Module — Single Internal Black-Box Entrypoint
 *
 * Pure, HTTP/Express-free asset container tools, repositories, services,
 * DTO/guard helpers, and atomic `asset_media` lifecycle operations.
 *
 * Peer modules and public gateways MUST import from this module rather than
 * reaching into `internal/assets/**` subpaths (except `public/api.js` mounting controllers).
 */

import { createLogger } from "#shared";
import {
    MediaValidationError,
    MediaConflictError,
} from "../errors.js";
import {
    getMediaRepository,
    isMediaInFlight,
    isCompletedHttpMedia,
    reapOrphanMedia,
} from "../media/tools.js";
import { AssetRepository } from "./db/AssetRepository.js";
import { AssetMediaRepository } from "./db/AssetMediaRepository.js";
import { createMediaInAsset } from "./db/assetMediaLinker.js";
import {
    createAssetPlaceholderAtomic,
    appendMediaToAsset,
} from "./db/assetMediaOps.js";
import { AssetUploadService } from "./services/AssetUploadService.js";
import { AssetService } from "./services/AssetService.js";
import { AssetMediaService } from "./services/AssetMediaService.js";
import { AssetAuthorizationService } from "./services/AssetAuthorizationService.js";
import { toAssetDto } from "./services/assetDto.js";
import { assertMediaUsable, assertAllowedMediaType } from "./services/mediaGuards.js";
import { setAssetsServices } from "./services/serviceAccessor.js";

const assetsToolsLogger = createLogger("assets-tools");

let _assetMediaRepo = null;

export function configureAssets(services = {}) {
    if (services.assetMediaRepository) _assetMediaRepo = services.assetMediaRepository;
    else if (services.db?.assetMedia) _assetMediaRepo = services.db.assetMedia;
    else if (services.db?.workflowMedia) _assetMediaRepo = services.db.workflowMedia;
    setAssetsServices(services);
}

export function getAssetMediaRepository() {
    if (!_assetMediaRepo) {
        _assetMediaRepo = new AssetMediaRepository();
    }
    return _assetMediaRepo;
}

/**
 * Links a media item to an asset container in `asset_media`.
 */
export async function linkMediaToEntity({
    mediaId,
    assetId = null,
    workflowId = null,
    role = "output",
    stepId = null,
    parentMediaId = null,
    isPrimary = false,
    metadata = {},
} = {}) {
    const resolvedAssetId = assetId || workflowId;
    if (!mediaId || !resolvedAssetId) {
        throw new MediaValidationError("mediaId and assetId are required for linkMediaToEntity");
    }

    const assetMediaRepo = getAssetMediaRepository();
    const result = await assetMediaRepo.linkMedia({
        assetId: resolvedAssetId,
        mediaId,
        role,
        ...(stepId ? { stepId } : {}),
        ...(parentMediaId ? { parentMediaId } : {}),
        is_primary: isPrimary,
        metadata,
    });

    const returnedAssetId = result?.asset_id || result?.workflow_id || resolvedAssetId;
    return {
        assetId: returnedAssetId,
        workflowId: returnedAssetId,
        mediaId: result?.media_id || mediaId,
        role: result?.role || role,
        isPrimary: Boolean(result?.is_primary),
        ...(result?.version_number !== undefined && result?.version_number !== null ? { versionNumber: result.version_number } : {}),
    };
}

async function loadHydratedAssetMedia(assetId, { assetMediaRepository = null, workflowMediaRepository = null, mediaRepository = null } = {}) {
    if (!assetId) return [];

    const repo = assetMediaRepository || workflowMediaRepository || getAssetMediaRepository();
    if (!repo || typeof repo.findByAsset !== "function") return [];

    let rawRows = [];
    try {
        rawRows = (await repo.findByAsset(assetId)) || [];
    } catch (err) {
        assetsToolsLogger.debug(
            { assetId, err: err?.message },
            "[AssetsTools] Unable to read asset_media rows for visual lookup"
        );
        return [];
    }

    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

    let mediaRepo = mediaRepository;
    const getMediaRepoSafe = () => {
        if (mediaRepo) return mediaRepo;
        try {
            mediaRepo = getMediaRepository();
        } catch {
            mediaRepo = null;
        }
        return mediaRepo;
    };

    const hydrated = [];
    for (const item of rawRows) {
        if (!item) continue;
        if (item.status !== undefined || item.url !== undefined) {
            hydrated.push(item);
            continue;
        }
        const itemId = item.id || item.media_id;
        const activeMediaRepo = getMediaRepoSafe();
        if (itemId && typeof activeMediaRepo?.findById === "function") {
            const full = await activeMediaRepo.findById(itemId).catch(() => null);
            if (full) {
                hydrated.push({ ...item, ...full, id: full.id || itemId });
                continue;
            }
        }
        hydrated.push(item);
    }

    return hydrated;
}

function toAssetVisualDto(item) {
    const mediaId = item.id || item.media_id || null;
    const stepId = item.step_id || item.stepId || null;
    const mimeType = item.mime_type || item.mimeType || null;
    const mediaType = item.media_type || item.mediaType || null;
    const versionNumber = item.version_number ?? item.versionNumber ?? null;
    const parentMediaId = item.parent_media_id ?? item.parentMediaId ?? null;
    const mediaMeta =
        (item.mediaMetadata && typeof item.mediaMetadata === "object" ? item.mediaMetadata : null) ||
        (item.metadata && typeof item.metadata === "object" && ("width" in item.metadata || "height" in item.metadata || "duration_ms" in item.metadata)
            ? item.metadata
            : {});
    const width = item.width !== undefined ? item.width : (mediaMeta.width ?? null);
    const height = item.height !== undefined ? item.height : (mediaMeta.height ?? null);
    return {
        mediaId,
        id: mediaId,
        url: item.url.trim(),
        role: item.role || item.mediaRole || null,
        isPrimary: Boolean(item.is_primary || item.isPrimary),
        status: item.status,
        width,
        height,
        ...(versionNumber !== null ? { versionNumber, version_number: versionNumber } : {}),
        ...(parentMediaId !== null ? { parentMediaId, parent_media_id: parentMediaId } : {}),
        ...(stepId ? { stepId, step_id: stepId } : {}),
        ...(mimeType ? { mimeType, mime_type: mimeType } : {}),
        ...(mediaType ? { mediaType, media_type: mediaType } : {}),
    };
}

/**
 * Resolves completed (`status === 'success'`), valid HTTP(S) visual media linked to an asset
 * via `asset_media`, prioritizing `is_primary = true` first and then `preferredRoles` order.
 */
export async function getAssetVisualMedia(
    assetId,
    {
        preferredRoles = ["sheet", "turnaround", "avatar", "detail", "reference", "output", "original"],
        excludeRoles = [],
        assetMediaRepository = null,
        workflowMediaRepository = null,
        mediaRepository = null,
    } = {}
) {
    const hydrated = await loadHydratedAssetMedia(assetId, {
        assetMediaRepository,
        workflowMediaRepository,
        mediaRepository,
    });
    if (hydrated.length === 0) return [];

    const excludeSet = new Set((Array.isArray(excludeRoles) ? excludeRoles : []).map((r) => String(r).toLowerCase()));
    const rolePriority = new Map(
        (Array.isArray(preferredRoles) ? preferredRoles : []).map((r, idx) => [String(r).toLowerCase(), idx])
    );
    const defaultRank = rolePriority.size;

    const validItems = hydrated.filter((item) => {
        if (!isCompletedHttpMedia(item)) return false;
        const role = String(item.role || item.mediaRole || "").toLowerCase();
        if (role && excludeSet.has(role)) return false;
        return true;
    });

    validItems.sort((a, b) => {
        const aPrimary = a.is_primary || a.isPrimary ? 0 : 1;
        const bPrimary = b.is_primary || b.isPrimary ? 0 : 1;
        if (aPrimary !== bPrimary) return aPrimary - bPrimary;

        const aRole = String(a.role || a.mediaRole || "").toLowerCase();
        const bRole = String(b.role || b.mediaRole || "").toLowerCase();
        const aRank = rolePriority.has(aRole) ? rolePriority.get(aRole) : defaultRank;
        const bRank = rolePriority.has(bRole) ? rolePriority.get(bRole) : defaultRank;
        return aRank - bRank;
    });

    const seenUrls = new Set();
    const results = [];
    for (const item of validItems) {
        const dto = toAssetVisualDto(item);
        if (seenUrls.has(dto.url)) continue;
        seenUrls.add(dto.url);
        results.push(dto);
    }

    return results;
}

/**
 * Resolves the canonical single visual media for an asset:
 *   1. The asset's `is_primary = true` media if `status === 'success'` with valid HTTP(S) `url`.
 *   2. If primary is failed/saved/missing URL, falls back to its `parent_media_id` /
 *      `generation_config.source_media_id` on the same asset (if valid `success` and not excluded),
 *      otherwise the latest completed non-excluded media on that asset.
 */
export async function getAssetPrimaryMedia(
    assetId,
    {
        excludeRoles = ["reference"],
        assetMediaRepository = null,
        workflowMediaRepository = null,
        mediaRepository = null,
    } = {}
) {
    const hydrated = await loadHydratedAssetMedia(assetId, {
        assetMediaRepository,
        workflowMediaRepository,
        mediaRepository,
    });
    if (hydrated.length === 0) return null;

    const excludeSet = new Set((Array.isArray(excludeRoles) ? excludeRoles : []).map((r) => String(r).toLowerCase()));
    const isEligible = (item) => {
        if (!isCompletedHttpMedia(item)) return false;
        const role = String(item.role || item.mediaRole || "").toLowerCase();
        return !(role && excludeSet.has(role));
    };

    const primary = hydrated.find((item) => item.is_primary === true || item.isPrimary === true);
    if (primary && isEligible(primary)) {
        return toAssetVisualDto(primary);
    }

    const refSourceId =
        (typeof primary?.parent_media_id === "string" && primary.parent_media_id.trim()
            ? primary.parent_media_id.trim()
            : null) ||
        (typeof primary?.parentMediaId === "string" && primary.parentMediaId.trim()
            ? primary.parentMediaId.trim()
            : null) ||
        (typeof primary?.generation_config?.source_media_id === "string" &&
        primary.generation_config.source_media_id.trim()
            ? primary.generation_config.source_media_id.trim()
            : null);
    if (refSourceId) {
        const directSource = hydrated.find(
            (item) => (item.id || item.media_id) === refSourceId && isEligible(item)
        );
        if (directSource) {
            return toAssetVisualDto(directSource);
        }
    }

    for (let i = hydrated.length - 1; i >= 0; i--) {
        if (isEligible(hydrated[i])) {
            return toAssetVisualDto(hydrated[i]);
        }
    }

    return null;
}

/**
 * Deletes a media item from DB and unlinks its asset association (when assetId is given).
 * Enforces the in-flight processing guard via `isMediaInFlight`.
 * Delegates asset-scoped deletes to `AssetMediaRepository.deleteByIdAndAsset` and
 * asset-less deletes to `reapOrphanMedia` from `../media/tools.js`.
 */
export async function deleteMedia({
    mediaId,
    assetId = null,
    workflowId = null,
    mediaRepository = null,
    assetMediaRepository = null,
    workflowMediaRepository = null,
} = {}) {
    if (!mediaId) throw new MediaValidationError("mediaId is required for deleteMedia");
    const resolvedAssetId = assetId || workflowId || null;

    const repo = mediaRepository || getMediaRepository();
    if (typeof repo?.findById === "function") {
        const record = await repo.findById(mediaId);
        if (isMediaInFlight(record)) {
            throw new MediaConflictError("Cannot delete media while it is still processing", {
                context: { mediaId, assetId: resolvedAssetId, workflowId: resolvedAssetId, status: record.status },
            });
        }
    }

    if (!resolvedAssetId) {
        const result = await reapOrphanMedia({ mediaId, mediaRepository: repo });
        if (result && typeof result === "object" && result.deleted === false) {
            return {
                deleted: false,
                preserved: true,
                mediaId,
                remainingLinks: Number(result.remainingLinks ?? result.remaining_links ?? 0),
            };
        }
        return { deleted: true, mediaId };
    }

    const injectedAssetMediaRepo = assetMediaRepository || workflowMediaRepository || null;
    let result;
    if (injectedAssetMediaRepo && typeof injectedAssetMediaRepo.deleteByIdAndAsset === "function") {
        result = await injectedAssetMediaRepo.deleteByIdAndAsset(mediaId, resolvedAssetId, { mediaRepo: repo });
    } else if (typeof repo?.deleteByIdAndAsset === "function") {
        result = await repo.deleteByIdAndAsset(mediaId, resolvedAssetId);
    } else {
        const defaultRepo = injectedAssetMediaRepo || getAssetMediaRepository();
        result = await defaultRepo.deleteByIdAndAsset(mediaId, resolvedAssetId, { mediaRepo: repo });
    }

    if (result && typeof result === "object" && result.deleted === false) {
        return {
            deleted: false,
            preserved: true,
            mediaId,
            remainingLinks: Number(result.remainingLinks ?? result.remaining_links ?? 0),
        };
    }

    return { deleted: true, mediaId };
}

// ── Assets Peer Module Surface Exports ────────────────────────────────────────

export {
    // Repositories & Services
    AssetRepository,
    AssetMediaRepository,
    AssetUploadService,
    AssetService,
    AssetMediaService,
    AssetAuthorizationService,

    // DTO & Guard Helpers
    toAssetDto,
    assertMediaUsable,
    assertAllowedMediaType,

    // Atomic Asset-Media Lifecycle Operations
    createMediaInAsset,
    createAssetPlaceholderAtomic,
    appendMediaToAsset,
};
