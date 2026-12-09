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
import { crudOperationLog, CrudServiceError, AppError, safePublicRouteError } from "#shared";
import { toAssetDto } from "./assetDto.js";
import { AssetAuthorizationService } from "./AssetAuthorizationService.js";
import { AssetMediaService } from "./AssetMediaService.js";
import { hasInFlightMedia } from "../../media/tools.js";
import { MediaConflictError } from "../../errors.js";
import { assertOwns } from "#identity/tools";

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

export class AssetService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db            - Repository map (db.assets, db.assetMedia, db.media, db.projects, db.folders)
     * @param {Object} deps.storageService - StorageService instance
     * @param {Object} [deps.authService] - Optional pre-configured AssetAuthorizationService
     * @param {Object} [deps.mediaService] - Optional pre-configured AssetMediaService
     * @param {Object} [deps.folderService] - Optional FolderService instance
     */
    constructor({ db, storageService, authService, mediaService, folderService = null, mediaUploadService = null }) {
        this.db = db;
        this.storageService = storageService;
        this.folderService = folderService;

        this.authService = authService || new AssetAuthorizationService({ db });
        this.mediaService = mediaService || new AssetMediaService({
            db,
            storageService,
            authService: this.authService,
            mediaUploadService,
        });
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
}

export default AssetService;
