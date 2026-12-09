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
import { WorkflowRepository } from "./db/WorkflowRepository.js";
import { WorkflowMediaRepository, AssetMediaRepository } from "./db/WorkflowMediaRepository.js";
import { createMediaInWorkflow } from "./db/workflowMediaLinker.js";
import {
    createGenerationPlaceholderAtomic,
    createAssetPlaceholderAtomic,
    appendMediaToWorkflow,
    appendMediaToAsset,
} from "./db/workflowMediaOps.js";
import { AssetUploadService } from "./services/AssetUploadService.js";
import { WorkflowService } from "./services/WorkflowService.js";
import { WorkflowMediaService } from "./services/WorkflowMediaService.js";
import { WorkflowAuthorizationService } from "./services/WorkflowAuthorizationService.js";
import { toAssetDto } from "./services/assetDto.js";
import { assertMediaUsable, assertAllowedMediaType } from "./services/mediaGuards.js";
import { setAssetsServices } from "./services/serviceAccessor.js";

const assetsToolsLogger = createLogger("assets-tools");

let _workflowMediaRepo = null;

export function configureAssets(services = {}) {
    if (services.assetMediaRepository) _workflowMediaRepo = services.assetMediaRepository;
    else if (services.workflowMediaRepository) _workflowMediaRepo = services.workflowMediaRepository;
    else if (services.db?.assetMedia) _workflowMediaRepo = services.db.assetMedia;
    else if (services.db?.workflowMedia) _workflowMediaRepo = services.db.workflowMedia;
    setAssetsServices(services);
}

export function getWorkflowMediaRepository() {
    if (!_workflowMediaRepo) {
        _workflowMediaRepo = new WorkflowMediaRepository();
    }
    return _workflowMediaRepo;
}

/**
 * Links a media item to an asset container in `asset_media`.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {string} [params.assetId]
 * @param {string} [params.workflowId]
 * @param {string} [params.role="output"]
 * @param {string|null} [params.stepId=null]
 * @param {string|null} [params.parentMediaId=null]
 * @param {boolean} [params.isPrimary=false]
 * @param {Object} [params.metadata={}]
 * @returns {Promise<Object>} Plain link record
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
        throw new MediaValidationError("mediaId and assetId/workflowId are required for linkMediaToEntity");
    }

    const wfRepo = getWorkflowMediaRepository();
    const result = await wfRepo.linkMedia({
        assetId: resolvedAssetId,
        workflowId: resolvedAssetId,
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

async function loadHydratedWorkflowMedia(workflowId, { workflowMediaRepository = null, mediaRepository = null } = {}) {
    if (!workflowId) return [];

    const wfRepo = workflowMediaRepository || getWorkflowMediaRepository();
    if (!wfRepo || typeof wfRepo.findByWorkflow !== "function") return [];

    let rawRows = [];
    try {
        rawRows = (await wfRepo.findByWorkflow(workflowId)) || [];
    } catch (err) {
        assetsToolsLogger.debug(
            { workflowId, err: err?.message },
            "[AssetsTools] Unable to read asset_media rows for visual lookup"
        );
        return [];
    }

    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

    let repo = mediaRepository;
    const getMediaRepoSafe = () => {
        if (repo) return repo;
        try {
            repo = getMediaRepository();
        } catch {
            repo = null;
        }
        return repo;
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

function toWorkflowVisualDto(item) {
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
export async function getWorkflowVisualMedia(
    workflowId,
    {
        preferredRoles = ["sheet", "turnaround", "avatar", "detail", "reference", "output", "original"],
        excludeRoles = [],
        workflowMediaRepository = null,
        mediaRepository = null,
    } = {}
) {
    const hydrated = await loadHydratedWorkflowMedia(workflowId, {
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
        const dto = toWorkflowVisualDto(item);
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
export async function getWorkflowPrimaryMedia(
    workflowId,
    {
        excludeRoles = ["reference"],
        workflowMediaRepository = null,
        mediaRepository = null,
    } = {}
) {
    const hydrated = await loadHydratedWorkflowMedia(workflowId, {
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
        return toWorkflowVisualDto(primary);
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
            return toWorkflowVisualDto(directSource);
        }
    }

    for (let i = hydrated.length - 1; i >= 0; i--) {
        if (isEligible(hydrated[i])) {
            return toWorkflowVisualDto(hydrated[i]);
        }
    }

    return null;
}

export const getAssetPrimaryMedia = getWorkflowPrimaryMedia;

/**
 * Deletes a media item from DB and unlinks its asset association (when assetId/workflowId is given).
 * Enforces the in-flight processing guard via `isMediaInFlight`.
 * Delegates asset-scoped deletes to `WorkflowMediaRepository.deleteByIdAndWorkflow` and
 * asset-less deletes to `reapOrphanMedia` from `../media/tools.js`.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {string|null} [params.assetId=null]
 * @param {string|null} [params.workflowId=null]
 * @param {Object|null} [params.mediaRepository=null]
 * @param {Object|null} [params.workflowMediaRepository=null]
 * @returns {Promise<{ deleted: boolean, preserved?: boolean, mediaId: string, remainingLinks?: number }>}
 */
export async function deleteMedia({
    mediaId,
    assetId = null,
    workflowId = null,
    mediaRepository = null,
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

    let result;
    if (workflowMediaRepository && typeof workflowMediaRepository.deleteByIdAndWorkflow === "function") {
        result = await workflowMediaRepository.deleteByIdAndWorkflow(mediaId, resolvedAssetId, { mediaRepo: repo });
    } else if (typeof repo?.deleteByIdAndWorkflow === "function") {
        result = await repo.deleteByIdAndWorkflow(mediaId, resolvedAssetId);
    } else {
        const wfRepo = workflowMediaRepository || getWorkflowMediaRepository();
        result = await wfRepo.deleteByIdAndWorkflow(mediaId, resolvedAssetId, { mediaRepo: repo });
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
    WorkflowRepository,
    WorkflowMediaRepository,
    AssetMediaRepository,
    AssetUploadService,
    WorkflowService,
    WorkflowMediaService,
    WorkflowAuthorizationService,

    // DTO & Guard Helpers
    toAssetDto,
    assertMediaUsable,
    assertAllowedMediaType,

    // Atomic Asset-Media Lifecycle Operations
    createMediaInWorkflow,
    createGenerationPlaceholderAtomic,
    createAssetPlaceholderAtomic,
    appendMediaToWorkflow,
    appendMediaToAsset,
};
