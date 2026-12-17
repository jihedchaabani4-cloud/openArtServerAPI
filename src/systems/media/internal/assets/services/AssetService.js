/**
 * AssetService
 * @owns System 4: Media & Storage — Assets
 * Platform Service — owns asset entity lifecycle, metadata mutation,
 * moving assets across folders/projects, and cascading deletion.
 *
 * Public methods:
 *   - updateAssetMetadata({ assetId, updates, userId, req })
 *   - patchAsset({ id, userId, body, req })
 *   - moveToFolder({ assetId, folderId, userId })
 *   - deleteAsset({ assetId, userId, req })
 *   - bulkDeleteAssets({ assetIds, userId, req })
 *   - listOwnedAssetIdsInFolders({ folderIds, userId, projectId, req })
 *   - unlinkAssetsFromFolders({ assetIds, folderIds, userId, projectId, req })
 *   - toggleLike({ assetId, userId, req })
 *   - bulkToggleLike({ assetIds, favorited, userId, req })
 *   - clearPrimaryMedia(params)
 *   - setPrimaryMedia(params)
 *   - detachMedia(params)
 *   - deleteMedia(params)
 */

import { randomUUID } from "node:crypto";
import {
    crudOperationLog,
    CrudServiceError,
    AppError,
    safePublicRouteError,
    parsePaginationParams,
    calculateAspectRatio,
    createLogger,
} from "#shared";
import { toAssetDto, toV1AssetDto, toV1AssetVersionDto } from "./assetDto.js";
import { AssetAuthorizationService } from "./AssetAuthorizationService.js";
import { AssetMediaService } from "./AssetMediaService.js";
import {
    hasInFlightMedia,
    isMediaInFlight,
    areAllWorkflowMediaFailed,
    DEFAULT_UPLOAD_POLICY,
    SourceResolver,
    extractOptionalMediaMetadata,
    getMediaRepository,
} from "../../media/tools.js";
import {
    MediaConflictError,
    MediaError,
    MediaNotFoundError,
    MediaStorageError,
    MediaValidationError,
} from "../../errors.js";
import { assertOwns } from "#identity/tools";

const assetServiceLogger = createLogger("asset_service");

function normalizeAssetIds(input) {
    const values = Array.isArray(input) ? input : [input];
    return [...new Set(values.map((v) => String(v || "").trim()).filter(Boolean))];
}

function createValidationError(message, operation, traceId) {
    return new CrudServiceError(message, {
        statusCode: 400,
        errorCode: "VALIDATION_ERROR",
        ...(traceId ? { traceId } : {}),
        operation,
    });
}

function createAssetAppError(message, statusCode, errorCode) {
    const err = new AppError(message, statusCode);
    err.errorCode = errorCode;
    return err;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_PATCH_KEYS = ["folderId", "folder_id", "projectId", "project_id", "userId", "user_id"];
const ALLOWED_SOURCE_TYPES = new Set(["upload", "generation"]);
const ALLOWED_VERSION_ROLES = new Set(["original", "output", "edit"]);

function isPlainObject(val) {
    return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function createV1ParamError(message, param) {
    const err = new MediaValidationError(message, { field: param, context: param ? { param } : {} });
    err.code = "invalid_parameter";
    err.errorCode = "invalid_parameter";
    if (param) err.param = param;
    return err;
}

function collectFolderSubtreeIds(allProjectFolders, rootFolderId) {
    const childrenByParent = new Map();
    for (const folder of allProjectFolders || []) {
        if (!folder?.id) continue;
        const parentId = folder.parent_id ?? folder.parentId ?? null;
        if (!parentId) continue;
        if (!childrenByParent.has(parentId)) {
            childrenByParent.set(parentId, []);
        }
        childrenByParent.get(parentId).push(folder.id);
    }

    const visited = new Set();
    const queue = [rootFolderId];
    while (queue.length > 0) {
        const current = queue.shift();
        if (!current || visited.has(current)) continue;
        visited.add(current);
        const kids = childrenByParent.get(current) || [];
        for (const kid of kids) {
            if (!visited.has(kid)) queue.push(kid);
        }
    }
    return [...visited];
}

function buildUploadedMediaRowPayload({ uploadedItem, userId, projectId }) {
    const optionalMeta = extractOptionalMediaMetadata(uploadedItem);
    const mediaType =
        optionalMeta.media_type ||
        (typeof uploadedItem.mimeType === "string" && uploadedItem.mimeType.toLowerCase().startsWith("audio/")
            ? "audio"
            : typeof uploadedItem.mimeType === "string" && uploadedItem.mimeType.toLowerCase().startsWith("video/")
                ? "video"
                : "image");
    const isAudio = mediaType === "audio";
    const width = isAudio ? null : (uploadedItem.width ?? null);
    const height = isAudio ? null : (uploadedItem.height ?? null);
    const aspectRatio = isAudio
        ? null
        : (uploadedItem.ratio || (width && height ? calculateAspectRatio(width, height) : null));

    const metadata = {};
    if (!isAudio) {
        if (width) metadata.width = width;
        if (height) metadata.height = height;
        if (aspectRatio) metadata.aspect_ratio = aspectRatio;
    }
    for (const key of ["duration_ms", "fps", "has_audio", "codec", "thumbnail_url"]) {
        if (optionalMeta[key] !== undefined) {
            metadata[key] = optionalMeta[key];
        }
    }
    if (uploadedItem.sampleRate !== undefined) metadata.sample_rate = uploadedItem.sampleRate;
    if (uploadedItem.channels !== undefined) metadata.channels = uploadedItem.channels;

    return {
        user_id: userId,
        project_id: projectId,
        step_id: "UPLOAD",
        status: "success",
        url: uploadedItem.url,
        media_type: mediaType,
        mime_type: optionalMeta.mime_type ?? uploadedItem.mimeType ?? null,
        file_size: optionalMeta.file_size ?? uploadedItem.size ?? uploadedItem.sizeBytes ?? null,
        width,
        height,
        metadata,
    };
}

export class AssetService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db               - Repository map (db.assets, db.assetMedia, db.media, db.projects, db.folders)
     * @param {Object} deps.storageService   - StorageService instance
     * @param {Object} [deps.authService]    - Optional pre-configured AssetAuthorizationService
     * @param {Object} [deps.mediaService]   - Optional pre-configured AssetMediaService
     * @param {Object} [deps.folderService]  - Optional FolderService instance
     * @param {Object} [deps.mediaUploadService] - Optional MediaUploadService instance
     * @param {Function} [deps.resolveProjectId] - Optional IoC project resolver ({ userId, projectId, folderId }) => Promise<string>
     */
    constructor({
        db,
        storageService,
        authService,
        mediaService,
        folderService = null,
        mediaUploadService = null,
        resolveProjectId = null,
    }) {
        this.db = db;
        this.storageService = storageService;
        this.folderService = folderService;
        this.mediaUploadService = mediaUploadService || mediaService?.mediaUploadService || null;
        this.resolveProjectId = typeof resolveProjectId === "function" ? resolveProjectId : null;

        this.authService = authService || new AssetAuthorizationService({ db });
        this.mediaService = mediaService || new AssetMediaService({
            db,
            storageService,
            authService: this.authService,
            mediaUploadService,
        });
    }

    /**
     * Late-binds the IoC project resolver callback (configured by container.js without importing #workspace/tools).
     *
     * @param {Function|null} fn
     */
    setResolveProjectId(fn) {
        this.resolveProjectId = typeof fn === "function" ? fn : null;
    }

    _assetRepo() {
        return this.db?.assets || this.db?.workflows;
    }

    _assetMediaRepo() {
        return this.db?.assetMedia || this.db?.workflowMedia;
    }

    _throwNotFound({ operation, userId, traceId, resourceId, resourceIds, log = true }) {
        if (log) {
            crudOperationLog({
                ...(traceId ? { traceId } : {}),
                operation,
                status: "error",
                userId,
                ...(resourceId !== undefined ? { resourceId } : {}),
                ...(resourceIds !== undefined ? { resourceIds } : {}),
                resourceType: "asset",
                errorCode: "NOT_FOUND",
                message: "Asset not found",
            });
        }
        throw new CrudServiceError("Asset not found", {
            statusCode: 404,
            errorCode: "NOT_FOUND",
            ...(traceId ? { traceId } : {}),
            operation,
        });
    }

    async _resolveTargetAssetId(rawId) {
        const assetRepo = this._assetRepo();
        const assetMediaRepo = this._assetMediaRepo();
        const cleanId = String(rawId || "").replace(/^(?:workflows|assets)\//, "").trim();
        const assetExists = await assetRepo?.findById(cleanId).catch(() => null);
        if (!assetExists && assetMediaRepo?.findByMedia) {
            const links = await assetMediaRepo.findByMedia(cleanId).catch(() => []);
            const linkedAssetId = links?.[0]?.asset_id || links?.[0]?.assetId || links?.[0]?.workflow_id || links?.[0]?.workflowId;
            if (linkedAssetId) return linkedAssetId;
        }
        return cleanId;
    }

    // ── updateAssetMetadata ──────────────────────────────────────────────────

    async updateAssetMetadata({ assetId, workflowId, updates, userId, req = null }) {
        const traceId = randomUUID();
        const start = Date.now();
        const cleanAssetId = String(assetId || workflowId || "").replace(/^(?:workflows|assets)\//, "").trim();
        const assetRepo = this._assetRepo();
        const assetMediaRepo = this._assetMediaRepo();

        crudOperationLog({ traceId, operation: "updateAssetMetadata", assetId: cleanAssetId });

        try {
            const isAuthorized = await this.authService.verifyAssetOwnership(cleanAssetId, userId, req);
            if (!isAuthorized) {
                this._throwNotFound({ operation: "updateAssetMetadata", userId, traceId, resourceId: cleanAssetId });
            }

            const allowedFields = {};
            if (updates.display_name !== undefined) {
                const cleaned = String(updates.display_name || "").replace(/^@+/, "").trim();
                if (cleaned.length > 0) allowedFields.display_name = cleaned;
            }
            if (updates.favorited !== undefined) {
                allowedFields.favorited = Boolean(updates.favorited);
            }

            let primaryUpdated = false;
            const primaryId = updates.primaryMediaId !== undefined ? updates.primaryMediaId : updates.primary_media_id;
            if (primaryId !== undefined) {
                primaryUpdated = true;
                if (primaryId) {
                    if (this.mediaService?.setPrimaryMedia) {
                        await this.mediaService.setPrimaryMedia({ assetId: cleanAssetId, mediaId: primaryId, userId, req });
                    } else if (assetMediaRepo?.setPrimaryMedia) {
                        await assetMediaRepo.setPrimaryMedia({ assetId: cleanAssetId, mediaId: primaryId });
                    }
                } else if (this.mediaService?.clearPrimaryMedia) {
                    await this.mediaService.clearPrimaryMedia({ assetId: cleanAssetId, userId, req });
                } else if (assetMediaRepo?.clearPrimaryMedia) {
                    await assetMediaRepo.clearPrimaryMedia({ assetId: cleanAssetId });
                }
            }

            if (Object.keys(allowedFields).length === 0 && !primaryUpdated) {
                throw createValidationError("No supported asset fields provided", "updateAssetMetadata", traceId);
            }

            const asset = Object.keys(allowedFields).length > 0
                ? await assetRepo.updateFields(cleanAssetId, allowedFields)
                : { id: cleanAssetId };

            if (primaryUpdated) {
                asset.primary_media_id = primaryId || null;
                asset.primaryMediaId = primaryId || null;
            }

            crudOperationLog({ traceId, operation: "updateAssetMetadata", status: "ok", durationMs: Date.now() - start, assetId: cleanAssetId });

            return { asset, workflow: asset };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "updateAssetMetadata",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    // ── toggleLike & bulkToggleLike ──────────────────────────────────────────

    async toggleLike({ assetId, workflowId, userId, req = null }) {
        const targetId = assetId || workflowId;
        const assetRepo = this._assetRepo();
        const isAuthorized = await this.authService.verifyAssetOwnership(targetId, userId, req);
        if (!isAuthorized) {
            this._throwNotFound({ operation: "toggleLike", userId, resourceId: targetId });
        }

        const asset = await assetRepo.findById(targetId, "favorited");
        const updated = await assetRepo.updateFields(targetId, { favorited: !asset?.favorited });
        return { favorited: updated?.favorited };
    }

    async bulkToggleLike({ assetIds, workflowIds = [], favorited, userId, req = null }) {
        const cleanIds = normalizeAssetIds(assetIds !== undefined ? assetIds : workflowIds);
        if (!cleanIds.length) {
            throw createValidationError("asset_ids or workflow_ids is required", "bulkToggleLike");
        }

        const ownedIds = await this.authService.verifyAssetOwnershipBulk(cleanIds, userId, req);
        if (!ownedIds) {
            this._throwNotFound({ operation: "bulkToggleLike", userId, resourceIds: cleanIds });
        }

        const assetRepo = this._assetRepo();
        const currentRows = await assetRepo.findFavoritedByIds(ownedIds);
        const allCurrentlyFavorited = (currentRows || []).every((row) => Boolean(row.favorited));
        const nextFavorited = favorited === undefined ? !allCurrentlyFavorited : Boolean(favorited);

        const data = await assetRepo.bulkUpdateFavorited(ownedIds, nextFavorited);

        return {
            asset_ids: ownedIds,
            workflow_ids: ownedIds,
            count: ownedIds.length,
            favorited: nextFavorited,
            assets: data || [],
            workflows: data || [],
        };
    }

    async _assertAssetsMediaNotInFlight(assetIds = []) {
        const cleanIds = normalizeAssetIds(assetIds);
        if (!cleanIds.length) return;

        const assetMediaRepo = this._assetMediaRepo();
        if (typeof assetMediaRepo?.findMediaStatusesByAssetIds === "function") {
            const statusMap = await assetMediaRepo.findMediaStatusesByAssetIds(cleanIds);
            if (statusMap instanceof Map) {
                for (const id of cleanIds) {
                    if (hasInFlightMedia(statusMap.get(id))) {
                        throw new MediaConflictError("Cannot delete asset while media is still processing", {
                            context: { assetId: id, workflowId: id },
                        });
                    }
                }
            }
            return;
        }

        if (typeof assetMediaRepo?.findByAsset === "function") {
            for (const id of cleanIds) {
                const rows = await assetMediaRepo.findByAsset(id);
                if (hasInFlightMedia(rows)) {
                    throw new MediaConflictError("Cannot delete asset while media is still processing", {
                        context: { assetId: id, workflowId: id },
                    });
                }
            }
        }
    }

    // ── deleteAsset ──────────────────────────────────────────────────────────

    async deleteAsset({ assetId, workflowId, userId, req = null }) {
        const traceId = randomUUID();
        const start = Date.now();
        const targetId = assetId || workflowId;
        const assetRepo = this._assetRepo();

        crudOperationLog({ traceId, operation: "deleteAsset", assetId: targetId });

        try {
            if (!targetId) {
                throw createValidationError("assetId is required", "deleteAsset", traceId);
            }

            const isAuthorized = await this.authService.verifyAssetOwnership(targetId, userId, req);
            if (!isAuthorized) {
                this._throwNotFound({ operation: "deleteAsset", userId, traceId, resourceId: targetId });
            }

            if (typeof this.mediaService?.assertAssetMediaNotInFlight === "function") {
                await this.mediaService.assertAssetMediaNotInFlight(targetId);
            } else {
                await this._assertAssetsMediaNotInFlight([targetId]);
            }

            const release = await this.mediaService.releaseAssetMedia({ assetId: targetId });
            await assetRepo.deleteById(targetId);

            crudOperationLog({ traceId, operation: "deleteAsset", status: "ok", durationMs: Date.now() - start, assetId: targetId });

            return {
                assetId: targetId,
                workflowId: targetId,
                unlinkedMediaCount: release.unlinkedMediaIds?.length || 0,
                deletedOrphanCount: release.deletedOrphanIds?.length || 0,
                deletedMediaCount: release.deletedOrphanIds?.length || 0,
                storageFailures: [],
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "deleteAsset",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    // ── bulkDeleteAssets ─────────────────────────────────────────────────────

    async bulkDeleteAssets({ assetIds, workflowIds = [], userId, req = null }) {
        const traceId = randomUUID();
        const start = Date.now();
        const cleanIds = normalizeAssetIds(assetIds !== undefined ? assetIds : workflowIds);

        crudOperationLog({ traceId, operation: "bulkDeleteAssets", count: cleanIds.length });

        try {
            if (!cleanIds.length) {
                throw createValidationError("asset_ids or workflow_ids is required", "bulkDeleteAssets", traceId);
            }

            const ownedIds = await this.authService.verifyAssetOwnershipBulk(cleanIds, userId, req);
            if (!ownedIds) {
                this._throwNotFound({ operation: "bulkDeleteAssets", userId, traceId, resourceIds: cleanIds });
            }

            await this._assertAssetsMediaNotInFlight(ownedIds);

            const results = await Promise.allSettled(
                ownedIds.map((id) => this.deleteAsset({ assetId: id, userId, req }))
            );

            const successful = results
                .filter((r) => r.status === "fulfilled")
                .map((r) => r.value.assetId || r.value.workflowId);

            crudOperationLog({ traceId, operation: "bulkDeleteAssets", status: "ok", durationMs: Date.now() - start, count: successful.length });

            return {
                asset_ids: successful,
                workflow_ids: successful,
                count: successful.length,
                results: results.map((r, i) => ({
                    id: ownedIds[i],
                    status: r.status,
                    ...(r.status === "fulfilled" ? r.value : { error: safePublicRouteError(r.reason).publicMessage }),
                })),
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "bulkDeleteAssets",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Lists every asset ID (active and already-trashed) whose folder_id is in folderIds
     * and verifies bulk ownership before any folder-deletion mutation runs.
     */
    async listOwnedAssetIdsInFolders({ folderIds = [], userId, projectId, req = null } = {}) {
        const uniqueFolderIds = [...new Set((folderIds || []).filter(Boolean))];
        if (!uniqueFolderIds.length || !userId || !projectId) return [];

        const ids = await this._assetRepo().listIdsByFolderIds({ folderIds: uniqueFolderIds, projectId, userId });
        if (!ids.length) return [];

        const ownedIds = await this.authService.verifyAssetOwnershipBulk(ids, userId, req);
        if (!ownedIds) {
            this._throwNotFound({ operation: "listOwnedAssetIdsInFolders", log: false });
        }
        return ownedIds;
    }

    /**
     * Clears folder_id = NULL on owned assets belonging to the given folders.
     */
    async unlinkAssetsFromFolders({ assetIds, workflowIds = [], folderIds = [], userId, projectId, req = null } = {}) {
        const cleanIds = normalizeAssetIds(assetIds !== undefined ? assetIds : workflowIds);
        const uniqueFolderIds = [...new Set((folderIds || []).filter(Boolean))];
        if (!cleanIds.length || !uniqueFolderIds.length || !userId || !projectId) {
            return { asset_ids: [], workflow_ids: [], count: 0 };
        }

        const ownedIds = await this.authService.verifyAssetOwnershipBulk(cleanIds, userId, req);
        if (!ownedIds) {
            this._throwNotFound({ operation: "unlinkAssetsFromFolders", log: false });
        }

        const unlinkedIds = await this._assetRepo().clearFolderIds({
            assetIds: ownedIds,
            folderIds: uniqueFolderIds,
            projectId,
        });
        return { asset_ids: unlinkedIds, workflow_ids: unlinkedIds, count: unlinkedIds.length };
    }

    // ── Media Delegations to AssetMediaService ────────────────────────────────

    async clearPrimaryMedia(params) {
        if (this.mediaService?.clearPrimaryMedia) return this.mediaService.clearPrimaryMedia(params);
        const assetMediaRepo = this._assetMediaRepo();
        if (assetMediaRepo?.clearPrimaryMedia) return assetMediaRepo.clearPrimaryMedia(params);
    }

    async setPrimaryMedia(params) { return this.mediaService.setPrimaryMedia(params); }
    async detachMedia(params) { return this.mediaService.detachMedia(params); }
    async deleteMedia(params) { return this.mediaService.deleteMedia(params); }

    // ── Folder & Patch Operations ─────────────────────────────────────────────

    /**
     * Moves an asset into a target folder within the same project, or to project root if folderId is null/"none".
     */
    async moveToFolder({ assetId, workflowId, folderId, userId }) {
        const rawTargetId = assetId || workflowId;
        if (!rawTargetId) throw createAssetAppError("Asset ID is required", 400, "VALIDATION_ERROR");
        if (!userId) throw createAssetAppError("Authentication required", 401, "UNAUTHORIZED");

        let targetFolderId = null;
        if (folderId !== null && folderId !== undefined && String(folderId).toLowerCase() !== "none") {
            if (typeof folderId !== "string" || !folderId.trim() || !UUID_REGEX.test(folderId.trim())) {
                throw createAssetAppError("folderId must be a valid UUID or null", 400, "VALIDATION_ERROR");
            }
            targetFolderId = folderId.trim();
        }

        const targetAssetId = await this._resolveTargetAssetId(rawTargetId);
        const asset = await assertOwns("asset", targetAssetId, userId);

        if (targetFolderId !== null) {
            if (this.folderService) {
                await this.folderService.assertFolderUsable(targetFolderId, userId, asset.project_id);
            } else {
                const folder = await this.db.folders.findOwnedInProject(targetFolderId, asset.project_id, userId);
                if (!folder) throw createAssetAppError("Target folder not found in project", 404, "NOT_FOUND");
            }
        }

        try {
            const updated = await this._assetRepo().updateFolderId(targetAssetId, targetFolderId, userId, asset.project_id);
            return toAssetDto(updated || { ...asset, folder_id: targetFolderId });
        } catch (dbErr) {
            if (dbErr.code === "23503" || dbErr.code === "PGRST116" || dbErr.statusCode === 404) {
                throw createAssetAppError("Asset or target folder not found in project", 404, "NOT_FOUND");
            }
            throw dbErr;
        }
    }

    /**
     * Handles generic asset update with mass-assignment defense, asset/media resolution,
     * and metadata update.
     */
    async patchAsset({ id, userId, body = {}, req = null }) {
        for (const key of FORBIDDEN_PATCH_KEYS) {
            if (body[key] !== undefined) {
                const err = createAssetAppError(`Updating '${key}' via generic asset update is forbidden`, 400, "MASS_ASSIGNMENT_FORBIDDEN");
                err.code = "MASS_ASSIGNMENT_FORBIDDEN";
                throw err;
            }
        }

        const targetAssetId = await this._resolveTargetAssetId(id);
        const { display_name, name, primary_media_id, favorited } = body;
        const updates = {};
        const targetName = display_name !== undefined ? display_name : name;
        if (targetName !== undefined) updates.display_name = targetName;
        if (primary_media_id !== undefined) updates.primary_media_id = primary_media_id;
        if (favorited !== undefined) updates.favorited = favorited;

        const result = await this.updateAssetMetadata({ assetId: targetAssetId, updates, userId, req });
        return { asset: result.asset, workflow: result.asset, displayName: targetName };
    }

    // ── /v1/assets Helpers ────────────────────────────────────────────────────

    _mediaRepo() {
        return this.db?.media || getMediaRepository();
    }

    async _assertProjectOwnedV1(projectId, userId) {
        if (typeof this.db?.projects?.findByUser === "function") {
            const matches = await this.db.projects.findByUser(userId, projectId);
            if (Array.isArray(matches) && matches.length > 0) return;
            throw new MediaNotFoundError("Project not found", { resourceId: projectId });
        }
        if (typeof this.db?.projects?.findById === "function") {
            const proj = await this.db.projects.findById(projectId);
            if (proj && proj.user_id === userId) return;
            throw new MediaNotFoundError("Project not found", { resourceId: projectId });
        }
        await assertOwns("project", projectId, userId);
    }

    async _resolveProjectIdV1({ userId, projectId = null, folderId = null, allowOmitted = false } = {}) {
        const rawProjectId = typeof projectId === "string" ? projectId.trim() : (projectId ?? "");

        if (!rawProjectId) {
            if (allowOmitted && !folderId) return null;
            if (this.resolveProjectId) {
                return await this.resolveProjectId({
                    userId,
                    projectId: null,
                    folderId: folderId || null,
                });
            }
            if (folderId && typeof this.db?.folders?.findOwned === "function") {
                const folder = await this.db.folders.findOwned(folderId, userId);
                if (!folder) {
                    throw new MediaNotFoundError("Folder not found", { resourceId: folderId });
                }
                if (folder.project_id) return folder.project_id;
            }
            if (typeof this.db?.projects?.ensureDefaultProject === "function") {
                const def = await this.db.projects.ensureDefaultProject(userId);
                if (def?.id) return def.id;
            }
            if (typeof this.db?.projects?.findMostRecentForUser === "function") {
                const latest = await this.db.projects.findMostRecentForUser(userId);
                if (latest?.id) return latest.id;
            }
            throw createV1ParamError("project_id is required.", "project_id");
        }

        if (rawProjectId === "default") {
            if (this.resolveProjectId) {
                return await this.resolveProjectId({
                    userId,
                    projectId: "default",
                    folderId: folderId || null,
                });
            }
            if (typeof this.db?.projects?.ensureDefaultProject === "function") {
                const def = await this.db.projects.ensureDefaultProject(userId);
                if (def?.id) return def.id;
            }
            throw createV1ParamError("Default project resolver is not configured.", "project_id");
        }

        if (!UUID_REGEX.test(rawProjectId)) {
            throw createV1ParamError("project_id must be a valid UUID or 'default'.", "project_id");
        }

        if (this.resolveProjectId) {
            return await this.resolveProjectId({
                userId,
                projectId: rawProjectId,
                folderId: folderId || null,
            });
        }

        await this._assertProjectOwnedV1(rawProjectId, userId);
        return rawProjectId;
    }

    async _assertFolderUsableInProject(folderId, userId, projectId) {
        if (!folderId) return null;
        if (this.folderService && typeof this.folderService.assertFolderUsable === "function") {
            return await this.folderService.assertFolderUsable(folderId, userId, projectId);
        }
        if (typeof this.db?.folders?.findOwnedInProject === "function") {
            const folder = await this.db.folders.findOwnedInProject(folderId, projectId, userId);
            if (!folder) {
                throw new MediaNotFoundError("Folder not found in project", { resourceId: folderId });
            }
            return folder;
        }
        if (typeof this.db?.folders?.findOwned === "function") {
            const folder = await this.db.folders.findOwned(folderId, userId);
            if (!folder || (projectId && folder.project_id !== projectId)) {
                throw new MediaNotFoundError("Folder not found in project", { resourceId: folderId });
            }
            return folder;
        }
        return null;
    }

    async _assertOwnedAssetRecord(assetId, userId, { allowTrashed = false } = {}) {
        if (!userId) {
            throw new AppError("Authentication required", 401);
        }
        const cleanAssetId = typeof assetId === "string" ? assetId.trim() : "";
        if (!cleanAssetId) {
            throw new MediaNotFoundError("Asset not found");
        }

        const isAuthorized = await this.authService.verifyAssetOwnership(cleanAssetId, userId);
        if (isAuthorized !== true) {
            throw new MediaNotFoundError("Asset not found", { resourceId: cleanAssetId });
        }

        const asset = await this._assetRepo().findById(cleanAssetId);
        if (!asset) {
            throw new MediaNotFoundError("Asset not found", { resourceId: cleanAssetId });
        }
        if (!allowTrashed && asset.deleted_at) {
            throw new MediaNotFoundError("Asset not found", { resourceId: cleanAssetId });
        }
        return asset;
    }

    async _assertOwnedMediaRecord(mediaId, userId) {
        const cleanMediaId = typeof mediaId === "string" ? mediaId.trim() : "";
        if (!cleanMediaId) {
            throw new MediaNotFoundError("Media not found");
        }

        const mediaRepo = this._mediaRepo();
        const record = typeof mediaRepo?.findById === "function" ? await mediaRepo.findById(cleanMediaId) : null;
        if (!record) {
            throw new MediaNotFoundError("Media not found", { resourceId: cleanMediaId });
        }

        let owned = false;
        if (record.user_id) {
            owned = record.user_id === userId;
        } else {
            if (
                typeof mediaRepo?.findMediaOwnershipRecord === "function" &&
                typeof this.authService?.verifyMediaOwnership === "function"
            ) {
                owned = (await this.authService.verifyMediaOwnership(cleanMediaId, userId)) === true;
            }
            if (!owned && record.project_id && typeof this.db?.projects?.findByUser === "function") {
                const matches = await this.db.projects.findByUser(userId, record.project_id);
                if (Array.isArray(matches) && matches.length > 0) {
                    owned = true;
                }
            }
        }

        if (!owned) {
            throw new MediaNotFoundError("Media not found", { resourceId: cleanMediaId });
        }

        return record;
    }

    async _hydrateVersionsByAssetIds(assetIds = []) {
        const cleanIds = [...new Set((assetIds || []).filter(Boolean))];
        const grouped = new Map(cleanIds.map((id) => [id, []]));
        if (cleanIds.length === 0) return grouped;

        const assetMediaRepo = this._assetMediaRepo();
        const mediaRepo = this._mediaRepo();
        let rawRows = [];

        if (typeof assetMediaRepo?.findByAssetIds === "function") {
            rawRows = (await assetMediaRepo.findByAssetIds(cleanIds)) || [];
        } else if (typeof assetMediaRepo?.findVersionsByAsset === "function") {
            const perAsset = await Promise.all(cleanIds.map((id) => assetMediaRepo.findVersionsByAsset(id)));
            rawRows = perAsset.flat().filter(Boolean);
        } else if (typeof assetMediaRepo?.findByAsset === "function") {
            const perAsset = await Promise.all(cleanIds.map((id) => assetMediaRepo.findByAsset(id)));
            rawRows = perAsset.flat().filter(Boolean);
        }

        const missingMediaIds = [];
        for (const row of rawRows) {
            if (!row) continue;
            const hasMediaFields =
                row.url !== undefined ||
                row.status !== undefined ||
                (row.media && typeof row.media === "object");
            const mid = row.media_id || row.mediaId || row.id;
            if (!hasMediaFields && mid) {
                missingMediaIds.push(mid);
            }
        }

        const mediaById = new Map();
        if (missingMediaIds.length > 0) {
            const uniqueMissing = [...new Set(missingMediaIds)];
            if (typeof mediaRepo?.findByIds === "function") {
                const fetched = (await mediaRepo.findByIds(uniqueMissing)) || [];
                for (const m of fetched) {
                    if (m?.id) mediaById.set(m.id, m);
                }
            } else if (typeof mediaRepo?.findById === "function") {
                const fetched = await Promise.all(uniqueMissing.map((mid) => mediaRepo.findById(mid).catch(() => null)));
                for (const m of fetched) {
                    if (m?.id) mediaById.set(m.id, m);
                }
            }
        }

        for (const row of rawRows) {
            if (!row) continue;
            const aid = row.asset_id || row.assetId || row.workflow_id || row.workflowId;
            if (!aid || !grouped.has(aid)) continue;
            const mid = row.media_id || row.mediaId || row.id;
            const extraMedia = mid ? mediaById.get(mid) || null : null;
            grouped.get(aid).push(extraMedia ? toV1AssetVersionDto(row, extraMedia) : toV1AssetVersionDto(row));
        }

        for (const [aid, list] of grouped.entries()) {
            list.sort((a, b) => (a.version_number ?? 0) - (b.version_number ?? 0));
            grouped.set(aid, list);
        }

        return grouped;
    }

    async _attachLinkRow({ assetId, mediaId, role = "output", parentMediaId = null, setPrimary = true, metadata = {} }) {
        const assetMediaRepo = this._assetMediaRepo();
        if (typeof assetMediaRepo?.attachVersion === "function") {
            const linkRow = await assetMediaRepo.attachVersion({
                assetId,
                mediaId,
                role,
                parentMediaId,
                setPrimary,
                metadata,
            });
            if (linkRow?.is_existing === true && setPrimary === true && linkRow?.is_primary !== true) {
                if (typeof assetMediaRepo.setPrimaryMedia === "function") {
                    await assetMediaRepo.setPrimaryMedia({ assetId, mediaId });
                }
                return { ...linkRow, is_primary: true };
            }
            return linkRow;
        }
        return await assetMediaRepo.linkMedia({
            assetId,
            mediaId,
            role,
            parentMediaId,
            is_primary: Boolean(setPrimary),
            metadata,
        });
    }

    async _getAssetMediaStatuses(assetId) {
        const assetMediaRepo = this._assetMediaRepo();
        if (typeof assetMediaRepo?.findMediaStatusesByAssetIds === "function") {
            const statusMap = await assetMediaRepo.findMediaStatusesByAssetIds([assetId]);
            return statusMap instanceof Map ? (statusMap.get(assetId) || []) : [];
        }
        if (typeof assetMediaRepo?.findByAsset === "function") {
            const rows = await assetMediaRepo.findByAsset(assetId);
            return Array.isArray(rows) ? rows : [];
        }
        return [];
    }

    async _uploadSourceToStorage(source, userId) {
        let descriptor;
        try {
            descriptor = SourceResolver.resolve(source);
        } catch (resolveErr) {
            throw createV1ParamError(resolveErr.message, "source");
        }
        if (descriptor.kind === "media_id") {
            throw createV1ParamError("Use media_id to attach an existing media record.", "source");
        }
        if (!this.mediaUploadService || typeof this.mediaUploadService.upload !== "function") {
            throw new MediaError("MEDIA_CONFIG_ERROR", "MediaUploadService is not configured on AssetService.", {
                statusCode: 500,
            });
        }

        const uploadRes = await this.mediaUploadService.upload({
            files: [source],
            policy: DEFAULT_UPLOAD_POLICY,
            maxFiles: 1,
            userId,
        });
        const uploadedList = Array.isArray(uploadRes) ? uploadRes : uploadRes?.uploaded;
        const uploadedItem = Array.isArray(uploadedList) ? uploadedList[0] : null;
        if (!uploadedItem || !uploadedItem.url) {
            throw new MediaStorageError("Failed to upload media to cloud storage.");
        }
        return uploadedItem;
    }

    async _persistUploadedMediaAndAttach({
        assetId,
        projectId,
        userId,
        uploadedItem,
        role = "output",
        parentMediaId = null,
        setPrimary = true,
        metadata = {},
        deleteAssetOnFailure = false,
    }) {
        const assetRepo = this._assetRepo();
        const assetMediaRepo = this._assetMediaRepo();
        const mediaRepo = this._mediaRepo();

        let createdMedia = null;
        let linkCreated = false;

        try {
            const mediaPayload = buildUploadedMediaRowPayload({
                uploadedItem,
                userId,
                projectId,
            });
            createdMedia = await mediaRepo.createMedia(mediaPayload);
            const linkRow = await this._attachLinkRow({
                assetId,
                mediaId: createdMedia.id,
                role,
                parentMediaId,
                setPrimary,
                metadata,
            });
            linkCreated = true;

            return toV1AssetVersionDto(linkRow, createdMedia);
        } catch (err) {
            let unlinkConfirmed = true;
            if (linkCreated && createdMedia?.id && typeof assetMediaRepo?.unlink === "function") {
                try {
                    await assetMediaRepo.unlink({ assetId, mediaId: createdMedia.id });
                } catch {
                    unlinkConfirmed = false;
                }
            }

            let mediaDeleted = !createdMedia;
            if (createdMedia?.id && unlinkConfirmed === true && typeof mediaRepo?.deleteById === "function") {
                try {
                    await mediaRepo.deleteById(createdMedia.id);
                    mediaDeleted = true;
                } catch {
                    mediaDeleted = false;
                }
            }

            if (
                uploadedItem?.storageKey &&
                mediaDeleted === true &&
                typeof this.mediaUploadService?.discard === "function"
            ) {
                await this.mediaUploadService.discard([uploadedItem.storageKey]).catch(() => null);
            }

            if (
                deleteAssetOnFailure === true &&
                mediaDeleted === true &&
                unlinkConfirmed === true &&
                typeof assetRepo?.deleteById === "function"
            ) {
                await assetRepo.deleteById(assetId).catch(() => null);
            }

            throw err;
        }
    }

    async _bestEffortDeleteStorageUrl(storageUrl, context = {}) {
        if (!storageUrl || !this.storageService) return;
        try {
            const storagePath =
                typeof this.storageService.extractStoragePath === "function"
                    ? this.storageService.extractStoragePath(storageUrl)
                    : typeof this.storageService.extractKey === "function"
                        ? this.storageService.extractKey(storageUrl)
                        : null;
            if (storagePath && typeof this.storageService.delete === "function") {
                await this.storageService.delete(storagePath);
            } else if (typeof this.storageService.deleteByUrl === "function") {
                await this.storageService.deleteByUrl(storageUrl);
            }
        } catch (storageErr) {
            assetServiceLogger.warn(
                { event: "asset.storage_cleanup_failed", ...context, err: storageErr?.message },
                "Best-effort storage cleanup failed"
            );
        }
    }

    // ── /v1/assets Public Service Methods ─────────────────────────────────────

    /**
     * Cursor-paginated listing of active assets owned by `userId`.
     * Supports project/folder/descendants/source_type/favorited/media_id filters and `?expand=versions`.
     */
    async listAssets({
        userId,
        projectId = null,
        folderId = undefined,
        includeDescendants = false,
        sourceType = null,
        favorited = undefined,
        mediaId = null,
        expandVersions = false,
        limit = 20,
        cursor = null,
    } = {}) {
        if (!userId) {
            throw new AppError("Authentication required", 401);
        }

        const { limit: parsedLimit, decodedCursor } = parsePaginationParams(
            { limit, cursor },
            { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
        );

        let normalizedSourceType = null;
        if (sourceType !== null && sourceType !== undefined && String(sourceType).trim() !== "") {
            normalizedSourceType = String(sourceType).trim().toLowerCase();
            if (!ALLOWED_SOURCE_TYPES.has(normalizedSourceType)) {
                throw createV1ParamError("source_type must be one of: upload, generation.", "source_type");
            }
        }

        let normalizedFavorited = undefined;
        if (favorited !== undefined && favorited !== null && favorited !== "") {
            if (typeof favorited === "boolean") {
                normalizedFavorited = favorited;
            } else if (typeof favorited === "string") {
                const lower = favorited.trim().toLowerCase();
                if (lower === "true") normalizedFavorited = true;
                else if (lower === "false") normalizedFavorited = false;
                else throw createV1ParamError("favorited must be a boolean ('true' or 'false').", "favorited");
            } else {
                throw createV1ParamError("favorited must be a boolean.", "favorited");
            }
        }

        let normalizedMediaId = null;
        if (mediaId !== null && mediaId !== undefined && String(mediaId).trim() !== "") {
            normalizedMediaId = String(mediaId).trim();
            if (!UUID_REGEX.test(normalizedMediaId)) {
                throw createV1ParamError("media_id must be a valid UUID.", "media_id");
            }
        }

        const resolvedProjectId = await this._resolveProjectIdV1({
            userId,
            projectId,
            allowOmitted: true,
        });

        let folderFilter = undefined;
        let folderIds = null;

        if (folderId !== undefined && folderId !== "") {
            if (folderId === null || String(folderId).trim().toLowerCase() === "none") {
                folderFilter = "none";
            } else {
                const cleanFolderId = String(folderId).trim();
                if (!UUID_REGEX.test(cleanFolderId)) {
                    throw createV1ParamError("folder_id must be a valid UUID or 'none'.", "folder_id");
                }

                let folderRecord = null;
                if (resolvedProjectId) {
                    folderRecord = await this._assertFolderUsableInProject(cleanFolderId, userId, resolvedProjectId);
                } else {
                    const folderFinder =
                        typeof this.db?.folders?.findOwned === "function"
                            ? this.db.folders.findOwned.bind(this.db.folders)
                            : typeof this.folderService?.folderRepo?.findOwned === "function"
                                ? this.folderService.folderRepo.findOwned.bind(this.folderService.folderRepo)
                                : null;
                    if (folderFinder) {
                        folderRecord = await folderFinder(cleanFolderId, userId);
                        if (!folderRecord) {
                            throw new MediaNotFoundError("Folder not found", { resourceId: cleanFolderId });
                        }
                    }
                }

                if (includeDescendants === true) {
                    const targetFolderProjectId = resolvedProjectId || folderRecord?.project_id || null;
                    const listFoldersByProject =
                        typeof this.db?.folders?.listByProject === "function"
                            ? this.db.folders.listByProject.bind(this.db.folders)
                            : typeof this.folderService?.folderRepo?.listByProject === "function"
                                ? this.folderService.folderRepo.listByProject.bind(this.folderService.folderRepo)
                                : null;
                    if (targetFolderProjectId && listFoldersByProject) {
                        const allProjectFolders = await listFoldersByProject(targetFolderProjectId, userId);
                        folderIds = collectFolderSubtreeIds(allProjectFolders, cleanFolderId);
                    } else {
                        folderIds = [cleanFolderId];
                    }
                } else {
                    folderFilter = cleanFolderId;
                }
            }
        }

        const { items, hasMore, nextCursor } = await this._assetRepo().listPaginated({
            userId,
            projectId: resolvedProjectId,
            folderId: folderFilter,
            folderIds,
            sourceType: normalizedSourceType,
            favorited: normalizedFavorited,
            mediaId: normalizedMediaId,
            limit: parsedLimit,
            decodedCursor,
        });

        const pageRows = items || [];
        const versionsMap = await this._hydrateVersionsByAssetIds(pageRows.map((a) => a.id));
        const data = pageRows.map((row) =>
            toV1AssetDto(row, {
                includeVersions: expandVersions === true,
                versions: versionsMap.get(row.id) || [],
            })
        );

        return {
            data,
            meta: {
                limit: parsedLimit,
                has_more: hasMore === true,
                next_cursor: nextCursor ?? null,
            },
        };
    }

    /**
     * SHARED CONTRACT WITH T3 `TrashService`:
     * Lists soft-deleted (`deleted_at IS NOT NULL`) assets with keyset cursor pagination
     * ordered `deleted_at DESC, id DESC`.
     *
     * @returns {Promise<{ items: Object[], meta: { limit: number, has_more: boolean, next_cursor: string|null } }>}
     */
    async listTrashedAssets({ userId, projectId = null, limit = 20, cursor = null } = {}) {
        if (!userId) {
            throw new AppError("Authentication required", 401);
        }

        const { limit: parsedLimit, decodedCursor } = parsePaginationParams(
            { limit, cursor },
            { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
        );

        const resolvedProjectId = await this._resolveProjectIdV1({
            userId,
            projectId,
            allowOmitted: true,
        });

        const { items, hasMore, nextCursor } = await this._assetRepo().listTrashedPaginated({
            userId,
            projectId: resolvedProjectId,
            limit: parsedLimit,
            decodedCursor,
        });

        const pageRows = items || [];
        const versionsMap = await this._hydrateVersionsByAssetIds(pageRows.map((a) => a.id));
        const mappedItems = pageRows.map((row) =>
            toV1AssetDto(row, {
                includeVersions: false,
                versions: versionsMap.get(row.id) || [],
            })
        );

        return {
            items: mappedItems,
            meta: {
                limit: parsedLimit,
                has_more: hasMore === true,
                next_cursor: nextCursor ?? null,
            },
        };
    }

    /**
     * Retrieves a single active owned Asset DTO with ordered `versions[]` (`version_number ASC`).
     * Throws 404 on missing, foreign, or trashed assets.
     */
    async getAsset({ assetId, userId } = {}) {
        const asset = await this._assertOwnedAssetRecord(assetId, userId, { allowTrashed: false });
        const versionsMap = await this._hydrateVersionsByAssetIds([asset.id]);
        return toV1AssetDto(asset, {
            includeVersions: true,
            versions: versionsMap.get(asset.id) || [],
        });
    }

    /**
     * Creates a new Asset container with optional primary media (v1):
     * - Attaches an existing owned `mediaId`, OR
     * - Uploads `source` (multipart/URL/base64) via `MediaUploadService` -> `MediaRepository.createMedia` -> `attachVersion`, OR
     * - Creates an empty Asset container if neither is provided.
     * Rolls back storage / media / container cleanly on failure.
     */
    async createAssetWithOptionalMedia({
        userId,
        name = null,
        projectId = null,
        folderId = null,
        mediaId = null,
        source = null,
        metadata = {},
    } = {}) {
        if (!userId) {
            throw new AppError("Authentication required", 401);
        }

        const cleanMediaId = typeof mediaId === "string" && mediaId.trim() ? mediaId.trim() : null;
        if (cleanMediaId && source) {
            throw createV1ParamError("Provide either media_id or a file/source upload, not both.", "media_id");
        }
        if (cleanMediaId && !UUID_REGEX.test(cleanMediaId)) {
            throw createV1ParamError("media_id must be a valid UUID.", "media_id");
        }

        let cleanName = null;
        if (name !== null && name !== undefined) {
            if (typeof name !== "string") {
                throw createV1ParamError("name must be a string.", "name");
            }
            const trimmed = name.trim();
            if (trimmed.length === 0 || trimmed.length > 200) {
                throw createV1ParamError("name must be between 1 and 200 characters.", "name");
            }
            cleanName = trimmed;
        }

        let cleanMetadata = {};
        if (metadata !== undefined && metadata !== null) {
            if (!isPlainObject(metadata)) {
                throw createV1ParamError("metadata must be a JSON object.", "metadata");
            }
            cleanMetadata = { ...metadata };
        }

        let cleanFolderId = null;
        if (folderId !== null && folderId !== undefined && String(folderId).trim() !== "") {
            const trimmedFolder = String(folderId).trim();
            if (trimmedFolder.toLowerCase() !== "none") {
                if (!UUID_REGEX.test(trimmedFolder)) {
                    throw createV1ParamError("folder_id must be a valid UUID or null.", "folder_id");
                }
                cleanFolderId = trimmedFolder;
            }
        }

        const targetProjectId = await this._resolveProjectIdV1({
            userId,
            projectId,
            folderId: cleanFolderId,
            allowOmitted: false,
        });

        if (cleanFolderId) {
            await this._assertFolderUsableInProject(cleanFolderId, userId, targetProjectId);
        }

        let existingMedia = null;
        if (cleanMediaId) {
            existingMedia = await this._assertOwnedMediaRecord(cleanMediaId, userId);
        }

        let uploadedItem = null;
        if (source) {
            uploadedItem = await this._uploadSourceToStorage(source, userId);
        }

        const assetRepo = this._assetRepo();
        const resolvedName = cleanName || uploadedItem?.originalName || "Untitled Asset";

        let containerAsset = null;
        try {
            containerAsset = await assetRepo.createAsset({
                project_id: targetProjectId,
                user_id: userId,
                display_name: resolvedName,
                source_type: "upload",
                folder_id: cleanFolderId,
                metadata: cleanMetadata,
            });
        } catch (createErr) {
            if (uploadedItem?.storageKey && typeof this.mediaUploadService?.discard === "function") {
                await this.mediaUploadService.discard([uploadedItem.storageKey]).catch(() => null);
            }
            throw createErr;
        }

        if (!existingMedia && !uploadedItem) {
            return toV1AssetDto(containerAsset, { includeVersions: true, versions: [] });
        }

        if (existingMedia) {
            try {
                const linkRow = await this._attachLinkRow({
                    assetId: containerAsset.id,
                    mediaId: existingMedia.id,
                    role: "original",
                    setPrimary: true,
                    metadata: {},
                });
                const versionDto = toV1AssetVersionDto(linkRow, existingMedia);
                return toV1AssetDto(containerAsset, {
                    includeVersions: true,
                    versions: [versionDto],
                });
            } catch (attachErr) {
                await assetRepo.deleteById(containerAsset.id).catch(() => null);
                throw attachErr;
            }
        }

        const versionDto = await this._persistUploadedMediaAndAttach({
            assetId: containerAsset.id,
            projectId: targetProjectId,
            userId,
            uploadedItem,
            role: "original",
            setPrimary: true,
            metadata: {},
            deleteAssetOnFailure: true,
        });
        return toV1AssetDto(containerAsset, {
            includeVersions: true,
            versions: [versionDto],
        });
    }

    /**
     * Consolidated `/v1/assets/:id` PATCH: supports rename (`name`), folder move (`folderId`,
     * including `null` to unfile), favorite toggle (`favorited`), primary version pin (`primaryMediaId`,
     * including `null` to clear), and `metadata` update in one call. Returns full `Asset` DTO.
     */
    async updateAssetV1({
        assetId,
        userId,
        name = undefined,
        folderId = undefined,
        favorited = undefined,
        primaryMediaId = undefined,
        metadata = undefined,
    } = {}) {
        const hasAnyField =
            name !== undefined ||
            folderId !== undefined ||
            favorited !== undefined ||
            primaryMediaId !== undefined ||
            metadata !== undefined;
        if (!hasAnyField) {
            throw createV1ParamError(
                "At least one updatable field (name, folder_id, favorited, primary_media_id, metadata) is required.",
                "body"
            );
        }

        const existing = await this._assertOwnedAssetRecord(assetId, userId, { allowTrashed: false });
        const cleanAssetId = existing.id;

        const fieldsToUpdate = {};

        if (name !== undefined) {
            if (typeof name !== "string") {
                throw createV1ParamError("name must be a non-empty string.", "name");
            }
            const trimmed = name.trim();
            if (trimmed.length === 0 || trimmed.length > 200) {
                throw createV1ParamError("name must be between 1 and 200 characters.", "name");
            }
            fieldsToUpdate.display_name = trimmed;
        }

        if (favorited !== undefined) {
            if (typeof favorited !== "boolean") {
                throw createV1ParamError("favorited must be a boolean.", "favorited");
            }
            fieldsToUpdate.favorited = favorited;
        }

        if (metadata !== undefined) {
            if (!isPlainObject(metadata)) {
                throw createV1ParamError("metadata must be a JSON object.", "metadata");
            }
            fieldsToUpdate.metadata = { ...metadata };
        }

        if (folderId !== undefined) {
            if (folderId === null || (typeof folderId === "string" && folderId.trim().toLowerCase() === "none")) {
                fieldsToUpdate.folder_id = null;
            } else {
                if (typeof folderId !== "string" || !UUID_REGEX.test(folderId.trim())) {
                    throw createV1ParamError("folder_id must be a valid UUID or null.", "folder_id");
                }
                const cleanFolderId = folderId.trim();
                await this._assertFolderUsableInProject(cleanFolderId, userId, existing.project_id);
                fieldsToUpdate.folder_id = cleanFolderId;
            }
        }

        let cleanPrimaryMediaId = undefined;
        if (primaryMediaId !== undefined) {
            if (primaryMediaId === null) {
                cleanPrimaryMediaId = null;
            } else {
                if (typeof primaryMediaId !== "string" || !UUID_REGEX.test(primaryMediaId.trim())) {
                    throw createV1ParamError("primary_media_id must be a valid UUID or null.", "primary_media_id");
                }
                cleanPrimaryMediaId = primaryMediaId.trim();
                const targetMediaRecord = await this._assertOwnedMediaRecord(cleanPrimaryMediaId, userId);

                const assetMediaRepo = this._assetMediaRepo();
                if (typeof assetMediaRepo?.isMediaLinkedToAsset === "function") {
                    const linked = await assetMediaRepo.isMediaLinkedToAsset({
                        assetId: cleanAssetId,
                        mediaId: cleanPrimaryMediaId,
                    });
                    if (linked !== true) {
                        throw new MediaValidationError("Media does not belong to this asset.", {
                            field: "primary_media_id",
                            context: { param: "primary_media_id", assetId: cleanAssetId, mediaId: cleanPrimaryMediaId },
                        });
                    }
                }
                const targetStatus = String(targetMediaRecord.status || "").toLowerCase();
                if (["failed", "rejected", "error"].includes(targetStatus)) {
                    throw new MediaError("MEDIA_NOT_COMPLETED", "Failed media cannot be set as primary.", {
                        statusCode: 403,
                        category: "USER_FAULT",
                    });
                }
            }
        }

        let updatedAsset = existing;
        if (Object.keys(fieldsToUpdate).length > 0) {
            updatedAsset = await this._assetRepo().updateFields(cleanAssetId, fieldsToUpdate);
        }

        if (cleanPrimaryMediaId !== undefined) {
            if (cleanPrimaryMediaId === null) {
                await this.clearPrimaryMedia({ assetId: cleanAssetId, userId });
            } else {
                await this.setPrimaryMedia({ assetId: cleanAssetId, mediaId: cleanPrimaryMediaId, userId });
            }
        }

        const versionsMap = await this._hydrateVersionsByAssetIds([cleanAssetId]);
        return toV1AssetDto(updatedAsset, {
            includeVersions: true,
            versions: versionsMap.get(cleanAssetId) || [],
        });
    }

    /**
     * `/v1/assets/:id` DELETE:
     * - Rejects in-flight assets with 409 `media_processing`.
     * - Default (`permanent = false`): soft-deletes via `assets.deleted_at` (except failed-only assets,
     *   which hard-delete immediately bypassing trash).
     * - `permanent = true`: hard-deletes + 3-table orphan reap.
     */
    async deleteAssetV1({ assetId, userId, permanent = false } = {}) {
        const asset = await this._assertOwnedAssetRecord(assetId, userId, { allowTrashed: true });
        const cleanAssetId = asset.id;

        const statuses = await this._getAssetMediaStatuses(cleanAssetId);
        if (hasInFlightMedia(statuses)) {
            throw new MediaConflictError("Cannot delete asset while media is still processing.", {
                code: "media_processing",
                statusCode: 409,
                context: { assetId: cleanAssetId },
            });
        }

        const isFailedOnly = areAllWorkflowMediaFailed(statuses);
        const shouldHardDelete = permanent === true || isFailedOnly === true;

        if (shouldHardDelete) {
            const release = await this.mediaService.releaseAssetMedia({ assetId: cleanAssetId });
            await this._assetRepo().deleteById(cleanAssetId);
            return {
                id: cleanAssetId,
                deleted: true,
                unlinked_media_count: release.unlinkedMediaIds?.length || 0,
                reaped_media_count: release.deletedOrphanIds?.length || 0,
            };
        }

        if (asset.deleted_at) {
            return {
                id: cleanAssetId,
                trashed: true,
                deleted_at: asset.deleted_at,
            };
        }

        const assetRepo = this._assetRepo();
        let trashedRow = null;
        if (typeof assetRepo.softDeleteAsset === "function") {
            trashedRow = await assetRepo.softDeleteAsset({ assetId: cleanAssetId, userId });
        } else if (typeof assetRepo.softDeleteAssets === "function") {
            const rows = await assetRepo.softDeleteAssets({ assetIds: [cleanAssetId], userId });
            trashedRow = rows?.[0] || null;
        } else if (typeof assetRepo.updateFields === "function") {
            trashedRow = await assetRepo.updateFields(cleanAssetId, { deleted_at: new Date().toISOString() });
        }

        return {
            id: cleanAssetId,
            trashed: true,
            deleted_at: trashedRow?.deleted_at || new Date().toISOString(),
        };
    }

    /**
     * Lists all versions of an owned active asset ordered `version_number ASC`.
     */
    async listVersions({ assetId, userId } = {}) {
        const asset = await this._assertOwnedAssetRecord(assetId, userId, { allowTrashed: false });
        const versionsMap = await this._hydrateVersionsByAssetIds([asset.id]);
        return versionsMap.get(asset.id) || [];
    }

    /**
     * Attaches an owned `mediaId` OR uploads a new `source` as the next version of an active asset.
     */
    async attachVersion({
        assetId,
        userId,
        mediaId = null,
        source = null,
        role = "output",
        parentMediaId = null,
        setPrimary = true,
        metadata = {},
    } = {}) {
        const asset = await this._assertOwnedAssetRecord(assetId, userId, { allowTrashed: false });
        const cleanAssetId = asset.id;

        const cleanMediaId = typeof mediaId === "string" && mediaId.trim() ? mediaId.trim() : null;
        if (cleanMediaId && source) {
            throw createV1ParamError("Provide either media_id or a file/source upload, not both.", "media_id");
        }
        if (!cleanMediaId && !source) {
            throw createV1ParamError("A media_id, file upload, source_url, or base64 payload is required.", "media_id");
        }
        if (cleanMediaId && !UUID_REGEX.test(cleanMediaId)) {
            throw createV1ParamError("media_id must be a valid UUID.", "media_id");
        }

        const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "output";
        if (!ALLOWED_VERSION_ROLES.has(normalizedRole)) {
            throw createV1ParamError("role must be one of: original, output, edit.", "role");
        }

        let cleanParentMediaId = null;
        if (parentMediaId !== null && parentMediaId !== undefined && String(parentMediaId).trim() !== "") {
            const trimmedParent = String(parentMediaId).trim();
            if (!UUID_REGEX.test(trimmedParent)) {
                throw createV1ParamError("parent_media_id must be a valid UUID.", "parent_media_id");
            }
            if (cleanMediaId && trimmedParent === cleanMediaId) {
                throw createV1ParamError("parent_media_id cannot reference media_id itself.", "parent_media_id");
            }
            await this._assertOwnedMediaRecord(trimmedParent, userId);
            cleanParentMediaId = trimmedParent;
        }

        let cleanMetadata = {};
        if (metadata !== undefined && metadata !== null) {
            if (!isPlainObject(metadata)) {
                throw createV1ParamError("metadata must be a JSON object.", "metadata");
            }
            cleanMetadata = { ...metadata };
        }

        const effectiveSetPrimary = setPrimary === undefined ? true : Boolean(setPrimary);

        if (cleanMediaId) {
            const mediaRow = await this._assertOwnedMediaRecord(cleanMediaId, userId);
            const linkRow = await this._attachLinkRow({
                assetId: cleanAssetId,
                mediaId: mediaRow.id,
                role: normalizedRole,
                parentMediaId: cleanParentMediaId,
                setPrimary: effectiveSetPrimary,
                metadata: cleanMetadata,
            });
            return toV1AssetVersionDto(linkRow, mediaRow);
        }

        const uploadedItem = await this._uploadSourceToStorage(source, userId);
        return this._persistUploadedMediaAndAttach({
            assetId: cleanAssetId,
            projectId: asset.project_id,
            userId,
            uploadedItem,
            role: normalizedRole,
            parentMediaId: cleanParentMediaId,
            setPrimary: effectiveSetPrimary,
            metadata: cleanMetadata,
            deleteAssetOnFailure: false,
        });
    }

    /**
     * Unlinks a version from an active asset with 409 in-flight guard, atomic 3-table orphan reap,
     * zero auto-promote on `is_primary`, and automatic deletion of the asset container if it was the last version.
     */
    async deleteVersion({ assetId, mediaId, userId } = {}) {
        const asset = await this._assertOwnedAssetRecord(assetId, userId, { allowTrashed: false });
        const cleanAssetId = asset.id;
        const cleanMediaId = typeof mediaId === "string" ? mediaId.trim() : "";
        if (!cleanMediaId) {
            throw new MediaNotFoundError("Asset version not found");
        }

        const assetMediaRepo = this._assetMediaRepo();
        const mediaRepo = this._mediaRepo();

        if (typeof assetMediaRepo?.isMediaLinkedToAsset === "function") {
            const linked = await assetMediaRepo.isMediaLinkedToAsset({
                assetId: cleanAssetId,
                mediaId: cleanMediaId,
            });
            if (linked !== true) {
                throw new MediaNotFoundError("Asset version not found", { resourceId: cleanMediaId });
            }
        } else if (typeof assetMediaRepo?.findByAsset === "function") {
            const links = await assetMediaRepo.findByAsset(cleanAssetId);
            const linked = (links || []).some(
                (l) => (l.media_id || l.mediaId || l.id) === cleanMediaId
            );
            if (linked !== true) {
                throw new MediaNotFoundError("Asset version not found", { resourceId: cleanMediaId });
            }
        }

        const mediaRec = typeof mediaRepo?.findById === "function"
            ? await mediaRepo.findById(cleanMediaId, "id, url, status")
            : null;
        if (isMediaInFlight(mediaRec)) {
            throw new MediaConflictError("Cannot delete version while media is still processing.", {
                code: "media_processing",
                statusCode: 409,
                context: { assetId: cleanAssetId, mediaId: cleanMediaId, status: mediaRec.status },
            });
        }

        if (typeof assetMediaRepo?.unlinkAndReapOrphan !== "function") {
            throw new MediaError(
                "SERVICE_UNAVAILABLE",
                "Media deletion service temporarily unavailable: atomic cleanup RPC is not installed",
                { statusCode: 503 }
            );
        }

        const reapResult = await assetMediaRepo.unlinkAndReapOrphan({
            assetId: cleanAssetId,
            mediaId: cleanMediaId,
            ...(this.db?.characterMedia ? { characterMediaRepo: this.db.characterMedia } : {}),
            ...(this.db?.elementMedia ? { elementMediaRepo: this.db.elementMedia } : {}),
        });

        if (reapResult?.unlinked !== true) {
            throw new MediaNotFoundError("Asset version not found", { resourceId: cleanMediaId });
        }

        const wasPrimary = reapResult.was_primary === true;
        let mediaReaped = reapResult.is_orphan === true;

        if (
            mediaReaped === true &&
            (this.db?.characterMedia || this.db?.elementMedia) &&
            typeof this.mediaService?._countEntityJunctionLinks === "function"
        ) {
            const entityLinks = await this.mediaService._countEntityJunctionLinks(cleanMediaId, { failClosed: true });
            if (entityLinks > 0) {
                mediaReaped = false;
            }
        }

        if (mediaReaped === true) {
            if (typeof mediaRepo?.deleteById === "function") {
                await mediaRepo.deleteById(cleanMediaId).catch(() => null);
            }
            const storageUrl = reapResult.storage_url || mediaRec?.url || null;
            await this._bestEffortDeleteStorageUrl(storageUrl, {
                assetId: cleanAssetId,
                mediaId: cleanMediaId,
            });
        }

        let assetDeleted = false;
        const remaining =
            typeof assetMediaRepo?.findByAsset === "function"
                ? await assetMediaRepo.findByAsset(cleanAssetId)
                : [];
        if (!Array.isArray(remaining) || remaining.length === 0) {
            await this._assetRepo().deleteById(cleanAssetId);
            assetDeleted = true;
        }
        // Zero auto-promote on `is_primary`: remaining versions keep their current primary state.

        return {
            asset_id: cleanAssetId,
            media_id: cleanMediaId,
            unlinked: true,
            was_primary: wasPrimary,
            media_reaped: mediaReaped,
            asset_deleted: assetDeleted,
        };
    }

    /**
     * Detaches a version from an active asset into a new standalone Asset (`409` if in-flight).
     * Attaches to the new asset BEFORE unlinking from the source asset (zero orphan window).
     */
    async detachVersion({
        assetId,
        mediaId,
        userId,
        name = null,
        projectId = null,
        folderId = null,
    } = {}) {
        const sourceAsset = await this._assertOwnedAssetRecord(assetId, userId, { allowTrashed: false });
        const cleanAssetId = sourceAsset.id;
        const cleanMediaId = typeof mediaId === "string" ? mediaId.trim() : "";
        if (!cleanMediaId) {
            throw new MediaNotFoundError("Asset version not found");
        }

        const assetMediaRepo = this._assetMediaRepo();
        const mediaRepo = this._mediaRepo();

        const sourceVersions =
            typeof assetMediaRepo?.findVersionsByAsset === "function"
                ? await assetMediaRepo.findVersionsByAsset(cleanAssetId)
                : typeof assetMediaRepo?.findByAsset === "function"
                    ? await assetMediaRepo.findByAsset(cleanAssetId)
                    : [];
        const matchingLink = (sourceVersions || []).find(
            (v) => (v.media_id || v.mediaId || v.id) === cleanMediaId
        );
        if (!matchingLink) {
            throw new MediaNotFoundError("Asset version not found", { resourceId: cleanMediaId });
        }

        const mediaRec = typeof mediaRepo?.findById === "function"
            ? await mediaRepo.findById(cleanMediaId)
            : null;
        if (!mediaRec) {
            throw new MediaNotFoundError("Media not found", { resourceId: cleanMediaId });
        }

        if (isMediaInFlight(mediaRec)) {
            throw new MediaConflictError("Cannot detach version while media is still processing.", {
                code: "media_processing",
                statusCode: 409,
                context: { assetId: cleanAssetId, mediaId: cleanMediaId, status: mediaRec.status },
            });
        }

        let cleanFolderId = null;
        if (folderId !== null && folderId !== undefined && String(folderId).trim() !== "") {
            const trimmedFolder = String(folderId).trim();
            if (trimmedFolder.toLowerCase() !== "none") {
                if (!UUID_REGEX.test(trimmedFolder)) {
                    throw createV1ParamError("folder_id must be a valid UUID or null.", "folder_id");
                }
                cleanFolderId = trimmedFolder;
            }
        }

        let targetProjectId;
        if (projectId !== null && projectId !== undefined && String(projectId).trim() !== "") {
            targetProjectId = await this._resolveProjectIdV1({
                userId,
                projectId,
                folderId: cleanFolderId,
                allowOmitted: false,
            });
        } else if (cleanFolderId) {
            targetProjectId = await this._resolveProjectIdV1({
                userId,
                projectId: null,
                folderId: cleanFolderId,
                allowOmitted: false,
            });
        } else {
            targetProjectId = sourceAsset.project_id || mediaRec.project_id;
        }

        if (cleanFolderId) {
            await this._assertFolderUsableInProject(cleanFolderId, userId, targetProjectId);
        }

        let newName = sourceAsset.display_name || "Detached Asset";
        if (name !== null && name !== undefined) {
            if (typeof name !== "string" || name.trim().length === 0 || name.trim().length > 200) {
                throw createV1ParamError("name must be between 1 and 200 characters.", "name");
            }
            newName = name.trim();
        }

        const assetRepo = this._assetRepo();
        const newAsset = await assetRepo.createAsset({
            project_id: targetProjectId,
            user_id: userId,
            display_name: newName,
            source_type: sourceAsset.source_type || "generation",
            folder_id: cleanFolderId,
            source_asset_id: cleanAssetId,
        });

        let attachedLink;
        try {
            attachedLink = await this._attachLinkRow({
                assetId: newAsset.id,
                mediaId: cleanMediaId,
                role: matchingLink.role || "output",
                parentMediaId: null,
                setPrimary: true,
                metadata: isPlainObject(matchingLink.linkMetadata) ? matchingLink.linkMetadata : {},
            });
        } catch (attachErr) {
            await assetRepo.deleteById(newAsset.id).catch(() => null);
            throw attachErr;
        }

        if (typeof assetMediaRepo?.unlink === "function") {
            await assetMediaRepo.unlink({ assetId: cleanAssetId, mediaId: cleanMediaId });
        }

        if (targetProjectId && targetProjectId !== mediaRec.project_id && typeof mediaRepo?.updateFields === "function") {
            await mediaRepo.updateFields(cleanMediaId, { project_id: targetProjectId });
        }

        const versionDto = toV1AssetVersionDto(attachedLink, {
            ...mediaRec,
            project_id: targetProjectId || mediaRec.project_id,
        });

        return toV1AssetDto(newAsset, {
            includeVersions: true,
            versions: [versionDto],
        });
    }
}

export default AssetService;
