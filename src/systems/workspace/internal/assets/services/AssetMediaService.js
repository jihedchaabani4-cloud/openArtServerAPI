/**
 * AssetMediaService
 * @owns System 4: Media & Storage — Assets
 * Facade service owning asset-media associations:
 * - Setting, clearing, and switching primary media for an asset
 * - Detaching media variations into independent asset containers
 * - Delegating attachment & rollback to AssetMediaAttachmentService
 * - Delegating in-flight checks, release, deletion, and orphan scanning to AssetMediaDeletionService
 */

import { randomUUID } from "node:crypto";
import { assertMediaUsable } from "./mediaGuards.js";
import { createMediaInAsset } from "../db/assetMediaLinker.js";
import { MediaError } from "../../errors.js";
import { crudOperationLog, CrudServiceError } from "#shared";
import { AssetMediaAttachmentService } from "./AssetMediaAttachmentService.js";
import { AssetMediaDeletionService, sanitizeStoragePath } from "./AssetMediaDeletionService.js";

export { sanitizeStoragePath };

export class AssetMediaService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db                 - Repository map (db.assets, db.media, db.assetMedia)
     * @param {Object} deps.storageService      - StorageService instance
     * @param {Object} deps.authService         - AssetAuthorizationService instance
     * @param {Object} deps.mediaUploadService  - MediaUploadService instance with discard method
     */
    constructor({ db, storageService, authService, mediaUploadService = null } = {}) {
        if (!authService || typeof authService.verifyAssetOwnership !== "function") {
            throw new MediaError(
                "MEDIA_CONFIGURATION_ERROR",
                "AssetMediaService requires authService with verifyAssetOwnership method.",
                { statusCode: 500 }
            );
        }
        if (!mediaUploadService || typeof mediaUploadService.discard !== "function") {
            throw new MediaError(
                "MEDIA_CONFIGURATION_ERROR",
                "AssetMediaService requires mediaUploadService with a discard method.",
                { statusCode: 500 }
            );
        }
        const assetMediaRepo = db?.assetMedia || db?.workflowMedia;
        if (!assetMediaRepo || typeof assetMediaRepo.findByMedia !== "function") {
            throw new MediaError(
                "MEDIA_CONFIGURATION_ERROR",
                "AssetMediaService requires db.assetMedia with findByMedia method.",
                { statusCode: 500 }
            );
        }
        this.db = db;
        this.storageService = storageService;
        this.authService = authService;
        this.mediaUploadService = mediaUploadService;

        this.attachmentService = new AssetMediaAttachmentService({
            db,
            authService,
            mediaUploadService,
        });
        this.deletionService = new AssetMediaDeletionService({
            db,
            storageService,
            authService,
        });
    }

    _assetRepo() {
        return this.db?.assets || this.db?.workflows;
    }

    _assetMediaRepo() {
        return this.db?.assetMedia || this.db?.workflowMedia;
    }

    // ── Attachment Delegations ────────────────────────────────────────────────

    _discardStorage(keys, opts) {
        return this.attachmentService._discardStorage(keys, opts);
    }

    _discardUploadedItems(items, assetId) {
        return this.attachmentService._discardUploadedItems(items, assetId);
    }

    resolveOwnedSourceMedia(options) {
        return this.attachmentService.resolveOwnedSourceMedia(options);
    }

    attachMediaItems(options) {
        return this.attachmentService.attachMediaItems(options);
    }

    rollbackAttachedMedia(rollbackHandle, options) {
        return this.attachmentService.rollbackAttachedMedia(rollbackHandle, options);
    }

    // ── Deletion Delegations ──────────────────────────────────────────────────

    assertAssetMediaNotInFlight(assetId) {
        return this.deletionService.assertAssetMediaNotInFlight(assetId);
    }

    releaseAssetMedia(options) {
        return this.deletionService.releaseAssetMedia(options);
    }

    scanOrphanMediaDryRun(options) {
        return this.deletionService.scanOrphanMediaDryRun(options);
    }

    deleteMedia(options) {
        return this.deletionService.deleteMedia(options);
    }

    _countEntityJunctionLinks(mediaId, options) {
        return this.deletionService._countEntityJunctionLinks(mediaId, options);
    }

    _countAllJunctionLinks(mediaId, options) {
        return this.deletionService._countAllJunctionLinks(mediaId, options);
    }

    // ── Primary Media & Detach Operations ─────────────────────────────────────

    /**
     * Clear the primary media designation for an asset container.
     */
    async clearPrimaryMedia({ assetId, workflowId, userId, req = null } = {}) {
        const targetAssetId = assetId || workflowId;
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "clearPrimaryMedia", assetId: targetAssetId });

        try {
            if (!targetAssetId) {
                throw new CrudServiceError("assetId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "clearPrimaryMedia",
                });
            }

            if (userId && this.authService?.verifyAssetOwnership) {
                const assetOk = await this.authService.verifyAssetOwnership(targetAssetId, userId, req);
                if (!assetOk) {
                    crudOperationLog({
                        traceId,
                        operation: "clearPrimaryMedia",
                        status: "error",
                        userId,
                        resourceId: targetAssetId,
                        resourceType: "asset",
                        errorCode: "NOT_FOUND",
                        message: "Asset not found",
                    });
                    throw new CrudServiceError("Asset not found", {
                        statusCode: 404,
                        errorCode: "NOT_FOUND",
                        traceId,
                        operation: "clearPrimaryMedia",
                    });
                }
            }

            const assetMediaRepo = this._assetMediaRepo();
            if (assetMediaRepo?.clearPrimaryMedia) {
                await assetMediaRepo.clearPrimaryMedia({ assetId: targetAssetId, workflowId: targetAssetId });
            }

            crudOperationLog({
                traceId,
                operation: "clearPrimaryMedia",
                status: "ok",
                durationMs: Date.now() - start,
                assetId: targetAssetId,
            });

            return {
                asset_id: targetAssetId,
                workflow_id: targetAssetId,
                primary_media_id: null,
                primaryMediaId: null,
                is_primary: false,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "clearPrimaryMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Set the primary media for an asset container.
     */
    async setPrimaryMedia({ assetId, workflowId, mediaId, userId, req = null } = {}) {
        const targetAssetId = assetId || workflowId;
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "setPrimaryMedia", assetId: targetAssetId, mediaId });

        try {
            if (mediaId === null) {
                return this.clearPrimaryMedia({ assetId: targetAssetId, userId, req });
            }
            if (!mediaId) {
                throw new CrudServiceError("media_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "setPrimaryMedia",
                });
            }

            const [assetOk, mediaOk] = await Promise.all([
                this.authService.verifyAssetOwnership(targetAssetId, userId, req),
                this.authService.verifyMediaOwnership(mediaId, userId, req),
            ]);

            if (!assetOk) {
                crudOperationLog({
                    traceId,
                    operation: "setPrimaryMedia",
                    status: "error",
                    userId,
                    resourceId: targetAssetId,
                    resourceType: "asset",
                    errorCode: "NOT_FOUND",
                    message: "Asset not found",
                });
                throw new CrudServiceError("Asset not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "setPrimaryMedia",
                });
            }
            if (!mediaOk) {
                crudOperationLog({
                    traceId,
                    operation: "setPrimaryMedia",
                    status: "error",
                    userId,
                    resourceId: mediaId,
                    resourceType: "media",
                    errorCode: "NOT_FOUND",
                    message: "Media not found",
                });
                throw new CrudServiceError("Media not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "setPrimaryMedia",
                });
            }

            await assertMediaUsable({ media_id: mediaId, asset_id: targetAssetId }, { allowProcessing: true, db: this.db });

            const assetMediaRepo = this._assetMediaRepo();
            if (assetMediaRepo?.setPrimaryMedia) {
                await assetMediaRepo.setPrimaryMedia({ assetId: targetAssetId, workflowId: targetAssetId, mediaId });
            }

            crudOperationLog({
                traceId,
                operation: "setPrimaryMedia",
                status: "ok",
                durationMs: Date.now() - start,
                assetId: targetAssetId,
                mediaId,
            });

            return {
                primary_media_id: mediaId,
                primaryMediaId: mediaId,
                media_id: mediaId,
                asset_id: targetAssetId,
                workflow_id: targetAssetId,
                is_primary: true,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "setPrimaryMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Detach a media item into its own independent asset container.
     */
    async detachMedia({ mediaId, projectId, displayName, userId, req = null } = {}) {
        const traceId = randomUUID();
        const start = Date.now();
        const assetRepo = this._assetRepo();
        const assetMediaRepo = this._assetMediaRepo();

        crudOperationLog({ traceId, operation: "detachMedia", mediaId });

        try {
            if (!mediaId) {
                throw new CrudServiceError("media_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "detachMedia",
                });
            }

            const isAuthorized = await this.authService.verifyMediaOwnership(mediaId, userId, req);
            if (!isAuthorized) {
                crudOperationLog({
                    traceId,
                    operation: "detachMedia",
                    status: "error",
                    userId,
                    resourceId: mediaId,
                    resourceType: "media",
                    errorCode: "NOT_FOUND",
                    message: "Media not found",
                });
                throw new CrudServiceError("Media not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "detachMedia",
                });
            }

            const media = await this.db.media.findById(mediaId);
            if (!media) {
                throw new CrudServiceError("Media not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "detachMedia",
                });
            }

            const status = (media.status || "").toString().toLowerCase();
            if (["processing", "pending", "uploading"].includes(status)) {
                throw new CrudServiceError("Cannot detach media while generation is in progress", {
                    statusCode: 403,
                    errorCode: "MEDIA_BUSY",
                    traceId,
                    operation: "detachMedia",
                });
            }

            let currentAssetId = null;
            if (assetMediaRepo?.findByMedia) {
                const links = await assetMediaRepo.findByMedia(mediaId).catch(() => []);
                currentAssetId = links[0]?.asset_id || links[0]?.assetId || links[0]?.workflow_id || links[0]?.workflowId || null;
            }
            const currentAsset = currentAssetId && assetRepo?.findById
                ? await assetRepo.findById(currentAssetId).catch(() => null)
                : null;

            const inferredProjectId = projectId || media.project_id || currentAsset?.project_id;
            const inferredUserId = userId || media.user_id || currentAsset?.user_id || null;
            const newName = displayName || currentAsset?.display_name || "Detached media";

            const newAsset = await assetRepo.createAsset({
                project_id: inferredProjectId,
                user_id: inferredUserId,
                display_name: newName,
            });

            if (currentAssetId && assetMediaRepo?.unlink) {
                await assetMediaRepo.unlink({ assetId: currentAssetId, workflowId: currentAssetId, mediaId }).catch(() => null);
            }
            await createMediaInAsset(this.db, {
                assetId: newAsset.id,
                mediaId,
                stepId: media.step_id,
                operation: "detachMedia:linkAssetMedia",
            });
            await this.db.media.updateFields(mediaId, { project_id: inferredProjectId });

            if (assetMediaRepo?.setPrimaryMedia) {
                await assetMediaRepo.setPrimaryMedia({ assetId: newAsset.id, workflowId: newAsset.id, mediaId });
            }
            const updatedAsset = { ...newAsset, primary_media_id: mediaId, primaryMediaId: mediaId };

            if (currentAssetId) {
                if (assetMediaRepo?.clearPrimaryMedia) {
                    await assetMediaRepo.clearPrimaryMedia({ assetId: currentAssetId, workflowId: currentAssetId }).catch(() => null);
                }
                if (assetRepo?.updatePrimaryMedia) {
                    await assetRepo.updatePrimaryMedia(currentAssetId, null).catch(() => null);
                }
            }

            crudOperationLog({
                traceId,
                operation: "detachMedia",
                status: "ok",
                durationMs: Date.now() - start,
                mediaId,
                newAssetId: newAsset.id,
            });

            return { asset: updatedAsset, workflow: updatedAsset };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "detachMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }
}

export default AssetMediaService;
