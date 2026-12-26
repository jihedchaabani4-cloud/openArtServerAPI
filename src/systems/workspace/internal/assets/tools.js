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
import { assertWorkspaceOwns as assertOwns } from "../ownership.js";
import {
    MediaError,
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
import { AssetService } from "./services/AssetService.js";
import { AssetMediaService } from "./services/AssetMediaService.js";
import { AssetAuthorizationService } from "./services/AssetAuthorizationService.js";
import { toAssetDto, toV1AssetDto, toV1AssetVersionDto } from "./services/assetDto.js";
import { assertMediaUsable, assertAllowedMediaType } from "./services/mediaGuards.js";
import { setAssetsServices, getAssetsServices } from "./services/serviceAccessor.js";

const assetsToolsLogger = createLogger("assets-tools");

let _assetRepo = null;
let _assetMediaRepo = null;

export function configureAssets(services = {}) {
    if (services.assetRepository !== undefined) _assetRepo = services.assetRepository;
    else if (services.db?.assets) _assetRepo = services.db.assets;

    if (services.assetMediaRepository !== undefined) _assetMediaRepo = services.assetMediaRepository;
    else if (services.db?.assetMedia) _assetMediaRepo = services.db.assetMedia;
    else if (services.db?.workflowMedia) _assetMediaRepo = services.db.workflowMedia;

    setAssetsServices(services);
}

function resolveAssetRepository(override = null) {
    if (override) return override;
    if (_assetRepo) return _assetRepo;
    const configuredDb = getAssetsServices()?.db;
    if (configuredDb?.assets) return configuredDb.assets;
    _assetRepo = new AssetRepository();
    return _assetRepo;
}

function resolveAssetService(override = null) {
    const service = override || getAssetsServices()?.assetService || null;
    if (!service) {
        throw new MediaError("MEDIA_CONFIG_ERROR", "AssetService is not configured", { statusCode: 500 });
    }
    return service;
}

function requireNonEmptyString(value, fieldName, operation) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed) {
        throw new MediaValidationError(`${fieldName} is required for ${operation}`, { field: fieldName });
    }
    return trimmed;
}

export function getAssetRepository() {
    return resolveAssetRepository();
}

export function getAssetMediaRepository() {
    if (!_assetMediaRepo) {
        _assetMediaRepo = new AssetMediaRepository();
    }
    return _assetMediaRepo;
}

/**
 * Creates a new versioned Asset container in a project.
 */
export async function createAsset({
    projectId,
    userId,
    displayName = null,
    sourceType = "upload",
    folderId = null,
    sourceAssetId = null,
    metadata = undefined,
    assetRepository = null,
} = {}) {
    const cleanProjectId = requireNonEmptyString(projectId, "projectId", "createAsset");
    const cleanUserId = requireNonEmptyString(userId, "userId", "createAsset");

    await assertOwns("project", cleanProjectId, cleanUserId);

    const repo = resolveAssetRepository(assetRepository);
    const created = await repo.createAsset({
        project_id: cleanProjectId,
        user_id: cleanUserId,
        display_name: displayName,
        source_type: sourceType,
        folder_id: folderId,
        source_asset_id: sourceAssetId,
        ...(metadata !== undefined ? { metadata } : {}),
    });

    return toAssetDto(created);
}

function extractAssetMediaFields(item) {
    const mediaId = item.media_id || item.mediaId || item.id || null;
    const url = typeof item.url === "string" && item.url.trim() ? item.url.trim() : null;
    const role = item.role || item.mediaRole || null;
    const isPrimary = Boolean(item.is_primary === true || item.isPrimary === true);
    const versionNumber = item.version_number ?? item.versionNumber ?? null;
    const parentMediaId = item.parent_media_id ?? item.parentMediaId ?? null;
    const stepId = item.step_id || item.stepId || null;
    const mimeType = item.mime_type || item.mimeType || null;
    const mediaType = item.media_type || item.mediaType || null;
    const mediaMeta =
        (item.mediaMetadata && typeof item.mediaMetadata === "object" ? item.mediaMetadata : null) ||
        (item.metadata && typeof item.metadata === "object" ? item.metadata : {});
    const width = item.width !== undefined ? item.width : (mediaMeta.width ?? null);
    const height = item.height !== undefined ? item.height : (mediaMeta.height ?? null);

    return {
        mediaId,
        url,
        role,
        isPrimary,
        status: item.status,
        width,
        height,
        versionNumber,
        parentMediaId,
        stepId,
        mimeType,
        mediaType,
        createdAt: item.created_at || item.create_time || null,
    };
}

function formatAssetMediaEntry(item) {
    if (!item || typeof item !== "object") return null;
    const f = extractAssetMediaFields(item);

    return {
        id: f.mediaId,
        media_id: f.mediaId,
        mediaId: f.mediaId,
        url: f.url,
        role: f.role,
        is_primary: f.isPrimary,
        isPrimary: f.isPrimary,
        status: f.status || (f.url ? "success" : "processing"),
        width: f.width,
        height: f.height,
        version_number: f.versionNumber,
        versionNumber: f.versionNumber,
        parent_media_id: f.parentMediaId,
        parentMediaId: f.parentMediaId,
        ...(f.stepId ? { step_id: f.stepId, stepId: f.stepId } : {}),
        ...(f.mimeType ? { mime_type: f.mimeType, mimeType: f.mimeType } : {}),
        ...(f.mediaType ? { media_type: f.mediaType, mediaType: f.mediaType } : {}),
        created_at: f.createdAt,
    };
}

function toHydratedAssetDto(asset, rawMediaRows = []) {
    const base = toAssetDto(asset);
    if (!base) return null;

    const media = (Array.isArray(rawMediaRows) ? rawMediaRows : [])
        .map(formatAssetMediaEntry)
        .filter(Boolean);

    const primaryItem =
        media.find((item) => item.is_primary === true) ||
        (base.primaryMediaId ? media.find((item) => item.id === base.primaryMediaId) : null) ||
        null;

    const primaryMediaId = primaryItem?.id || base.primaryMediaId || null;
    const primaryMediaUrl = primaryItem?.url || null;

    return {
        ...base,
        primaryMediaId,
        primary_media_id: primaryMediaId,
        primary_media_url: primaryMediaUrl,
        media,
    };
}

/**
 * Retrieves a hydrated Asset DTO by ID, enforcing fail-closed ownership when `userId` is provided.
 * Returns `null` when missing.
 */
export async function getAssetById({
    assetId,
    userId = null,
    assetRepository = null,
    assetMediaRepository = null,
    mediaRepository = null,
} = {}) {
    const cleanAssetId = requireNonEmptyString(assetId, "assetId", "getAssetById");

    if (userId) {
        await assertOwns("asset", cleanAssetId, userId);
    }

    const repo = resolveAssetRepository(assetRepository);
    const asset = await repo.findById(cleanAssetId);
    if (!asset) return null;

    const hydratedRows = await loadHydratedAssetMedia(asset.id || cleanAssetId, {
        assetMediaRepository,
        mediaRepository,
    });

    return toHydratedAssetDto(asset, hydratedRows);
}

/**
 * Lists active project Assets with pagination and optional folder filtering,
 * hydrated with `media[]`, `primary_media_id`, and `primary_media_url`.
 */
export async function listProjectAssets({
    projectId,
    userId = null,
    limit = 50,
    offset = 0,
    folderId = undefined,
    assetRepository = null,
    assetMediaRepository = null,
    mediaRepository = null,
} = {}) {
    const cleanProjectId = requireNonEmptyString(projectId, "projectId", "listProjectAssets");

    if (userId) {
        await assertOwns("project", cleanProjectId, userId);
    }

    const safeLimit = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(200, Math.floor(Number(limit)))) : 50;
    const safeOffset = Number.isFinite(Number(offset)) ? Math.max(0, Math.floor(Number(offset))) : 0;

    const repo = resolveAssetRepository(assetRepository);
    const rawAssets = (await repo.findByProject(cleanProjectId)) || [];

    const filtered = rawAssets.filter((row) => {
        if (!row || row.deleted_at) return false;
        if (folderId === undefined) return true;
        const rowFolderId = row.folder_id ?? row.folderId ?? null;
        if (folderId === null) return rowFolderId === null;
        return rowFolderId === String(folderId).trim();
    });

    const page = filtered.slice(safeOffset, safeOffset + safeLimit);
    if (page.length === 0) return [];

    const mediaRepo = assetMediaRepository || getAssetMediaRepository();
    const mediaByAssetId = new Map();

    if (mediaRepo && typeof mediaRepo.findByAssetIds === "function") {
        const pageIds = page.map((a) => a.id).filter(Boolean);
        let allRows = [];
        try {
            allRows = (await mediaRepo.findByAssetIds(pageIds)) || [];
        } catch (err) {
            assetsToolsLogger.debug(
                { projectId: cleanProjectId, err: err?.message },
                "[AssetsTools] Unable to bulk-load asset_media rows for listProjectAssets"
            );
            allRows = [];
        }

        const hydratedRows = await hydrateAssetMediaRows(allRows, { mediaRepository });
        for (const row of hydratedRows) {
            const aid = row.asset_id || row.assetId;
            if (!aid) continue;

            if (!mediaByAssetId.has(aid)) mediaByAssetId.set(aid, []);
            mediaByAssetId.get(aid).push(row);
        }
    } else {
        await Promise.all(
            page.map(async (asset) => {
                const rows = await loadHydratedAssetMedia(asset.id, {
                    assetMediaRepository: mediaRepo,
                    mediaRepository,
                });
                mediaByAssetId.set(asset.id, rows);
            })
        );
    }

    return page.map((asset) => toHydratedAssetDto(asset, mediaByAssetId.get(asset.id) || []));
}

/**
 * Updates an Asset's metadata and/or folder assignment by delegating cleanly to
 * `AssetService.patchAsset` and `AssetService.moveToFolder` (zero HTTP `req`/`res`).
 */
export async function updateAsset({
    assetId,
    userId,
    updates = {},
    assetService = null,
} = {}) {
    const cleanAssetId = requireNonEmptyString(assetId, "assetId", "updateAsset");
    const cleanUserId = requireNonEmptyString(userId, "userId", "updateAsset");
    if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
        throw new MediaValidationError("updates must be a plain object for updateAsset", { field: "updates" });
    }

    const service = resolveAssetService(assetService);
    const hasFolderUpdate = updates.folderId !== undefined || updates.folder_id !== undefined;
    if (!hasFolderUpdate) {
        return service.patchAsset({ id: cleanAssetId, userId: cleanUserId, body: updates });
    }

    const targetFolderId = updates.folderId !== undefined ? updates.folderId : updates.folder_id;
    const remainingUpdates = {};
    for (const [key, value] of Object.entries(updates)) {
        if (key === "folderId" || key === "folder_id" || value === undefined) continue;
        remainingUpdates[key] = value;
    }
    const hasRemainingUpdates = Object.keys(remainingUpdates).length > 0;

    if (typeof service.moveToFolder !== "function") {
        throw new MediaError("MEDIA_CONFIG_ERROR", "AssetService.moveToFolder is not available", { statusCode: 500 });
    }

    if (!hasRemainingUpdates) {
        const moved = await service.moveToFolder({
            assetId: cleanAssetId,
            folderId: targetFolderId,
            userId: cleanUserId,
        });
        if (moved && typeof moved === "object" && "asset" in moved) {
            return moved;
        }
        const resolvedFolderId =
            moved?.folderId !== undefined
                ? moved.folderId
                : (moved?.folder_id !== undefined ? moved.folder_id : null);
        const assetPayload =
            moved && typeof moved === "object"
                ? { ...moved, folderId: resolvedFolderId, folder_id: resolvedFolderId }
                : { id: cleanAssetId, folderId: resolvedFolderId, folder_id: resolvedFolderId };
        return { ...assetPayload, asset: assetPayload };
    }

    const patchResult = await service.patchAsset({
        id: cleanAssetId,
        userId: cleanUserId,
        body: remainingUpdates,
    });
    const moved = await service.moveToFolder({
        assetId: cleanAssetId,
        folderId: targetFolderId,
        userId: cleanUserId,
    });
    const resolvedFolderId =
        moved?.folderId !== undefined
            ? moved.folderId
            : (moved?.folder_id !== undefined ? moved.folder_id : null);

    return {
        ...patchResult,
        asset: {
            ...(patchResult?.asset || {}),
            folderId: resolvedFolderId,
            folder_id: resolvedFolderId,
        },
    };
}

/**
 * Safely deletes an Asset by delegating cleanly to `AssetService.deleteAsset` (zero HTTP `req`/`res`).
 */
export async function deleteAsset({
    assetId,
    userId,
    assetService = null,
} = {}) {
    const cleanAssetId = requireNonEmptyString(assetId, "assetId", "deleteAsset");
    const cleanUserId = requireNonEmptyString(userId, "userId", "deleteAsset");

    const service = resolveAssetService(assetService);
    return service.deleteAsset({ assetId: cleanAssetId, userId: cleanUserId });
}

/**
 * Pins a versioned media item as the Asset's primary media by delegating cleanly
 * to `AssetService.setPrimaryMedia` (zero HTTP `req`/`res`).
 */
export async function setAssetPrimaryMedia({
    assetId,
    mediaId,
    userId,
    assetService = null,
} = {}) {
    const cleanAssetId = requireNonEmptyString(assetId, "assetId", "setAssetPrimaryMedia");
    const cleanMediaId = requireNonEmptyString(mediaId, "mediaId", "setAssetPrimaryMedia");
    const cleanUserId = requireNonEmptyString(userId, "userId", "setAssetPrimaryMedia");

    const service = resolveAssetService(assetService);
    return service.setPrimaryMedia({ assetId: cleanAssetId, mediaId: cleanMediaId, userId: cleanUserId });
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

async function hydrateAssetMediaRows(rawRows = [], { mediaRepository = null } = {}) {
    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

    let activeMediaRepo = mediaRepository;
    const getMediaRepoSafe = () => {
        if (activeMediaRepo) return activeMediaRepo;
        try {
            activeMediaRepo = getMediaRepository();
        } catch {
            activeMediaRepo = null;
        }
        return activeMediaRepo;
    };

    const hydrated = [];
    for (const item of rawRows) {
        if (!item) continue;
        if (item.status !== undefined || item.url !== undefined) {
            hydrated.push(item);
            continue;
        }
        const itemId = item.media_id || item.id;
        const mRepo = getMediaRepoSafe();
        if (itemId && typeof mRepo?.findById === "function") {
            const full = await mRepo.findById(itemId).catch(() => null);
            if (full) {
                hydrated.push({ ...item, ...full, id: full.id || itemId });
                continue;
            }
        }
        hydrated.push(item);
    }

    return hydrated;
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

    return hydrateAssetMediaRows(rawRows, { mediaRepository });
}

function toAssetVisualDto(item) {
    const f = extractAssetMediaFields(item);
    return {
        mediaId: f.mediaId,
        id: f.mediaId,
        url: f.url,
        role: f.role,
        isPrimary: f.isPrimary,
        status: f.status,
        width: f.width,
        height: f.height,
        ...(f.versionNumber !== null ? { versionNumber: f.versionNumber, version_number: f.versionNumber } : {}),
        ...(f.parentMediaId !== null ? { parentMediaId: f.parentMediaId, parent_media_id: f.parentMediaId } : {}),
        ...(f.stepId ? { stepId: f.stepId, step_id: f.stepId } : {}),
        ...(f.mimeType ? { mimeType: f.mimeType, mime_type: f.mimeType } : {}),
        ...(f.mediaType ? { mediaType: f.mediaType, media_type: f.mediaType } : {}),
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

// ── Asset Soft-Delete / Trash Port Helpers (Consumed by Layer 4 Trash Module) ─

function resolveAssetTrashRepo(assetRepo = null) {
    if (assetRepo) return assetRepo;
    const { db } = getAssetsServices();
    return db?.assets || db?.workflows || null;
}

export async function softDeleteAsset({ assetId, userId, assetRepo = null } = {}) {
    const repo = resolveAssetTrashRepo(assetRepo);
    if (!repo) return null;
    if (typeof repo.softDeleteAsset === "function") {
        return repo.softDeleteAsset({ assetId, workflowId: assetId, userId });
    }
    if (typeof repo.softDeleteAssets === "function") {
        const rows = await repo.softDeleteAssets({ assetIds: [assetId], workflowIds: [assetId], userId });
        return rows?.[0] || null;
    }
    return null;
}

export async function softDeleteAssets({ assetIds = [], userId, assetRepo = null } = {}) {
    const repo = resolveAssetTrashRepo(assetRepo);
    if (!repo) return [];
    if (typeof repo.softDeleteAssets === "function") {
        return repo.softDeleteAssets({ assetIds, workflowIds: assetIds, userId });
    }
    if (typeof repo.softDeleteAsset === "function") {
        const rows = [];
        for (const id of assetIds) {
            const row = await repo.softDeleteAsset({ assetId: id, workflowId: id, userId });
            if (row) rows.push(row);
        }
        return rows;
    }
    return [];
}

export async function restoreAsset({ assetId, userId, assetRepo = null } = {}) {
    const repo = resolveAssetTrashRepo(assetRepo);
    if (!repo || typeof repo.restoreAsset !== "function") return null;
    return repo.restoreAsset({ assetId, workflowId: assetId, userId });
}

export async function restoreAssets({ assetIds = null, userId, assetRepo = null } = {}) {
    const repo = resolveAssetTrashRepo(assetRepo);
    if (!repo || typeof repo.restoreAssets !== "function") return [];
    return repo.restoreAssets({ assetIds, workflowIds: assetIds, userId });
}

export async function findTrashedAssetIds({ userId, assetIds = null, assetRepo = null } = {}) {
    const repo = resolveAssetTrashRepo(assetRepo);
    if (!repo || typeof repo.findTrashedAssetIds !== "function") return [];
    return repo.findTrashedAssetIds({ userId, assetIds, workflowIds: assetIds });
}

export async function listTrashedAssetIdsByProject({ projectId, assetRepo = null } = {}) {
    const repo = resolveAssetTrashRepo(assetRepo);
    if (!projectId || !repo || typeof repo.findByProject !== "function") return [];
    const result = await repo.findByProject(projectId, { partitioned: true });
    const trashed = result?.trashed || [];
    return [...new Set(trashed.map((row) => row?.id).filter(Boolean))];
}

// ── Assets Peer Module Surface Exports ────────────────────────────────────────

export {
    // Repositories & Services
    AssetRepository,
    AssetMediaRepository,
    AssetService,
    AssetMediaService,
    AssetAuthorizationService,

    // DTO & Guard Helpers
    toAssetDto,
    toV1AssetDto,
    toV1AssetVersionDto,
    assertMediaUsable,
    assertAllowedMediaType,

    // Atomic Asset-Media Lifecycle Operations
    createMediaInAsset,
    createAssetPlaceholderAtomic,
    appendMediaToAsset,
};
