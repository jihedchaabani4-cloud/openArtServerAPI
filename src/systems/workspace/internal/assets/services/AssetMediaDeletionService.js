/**
 * AssetMediaDeletionService
 * @owns System 4: Media & Storage — Assets
 * Owns in-flight guards, asset-media release, orphan-safe media deletion, and dry-run orphan scanning.
 */
import { randomUUID } from "node:crypto";
import { isMediaInFlight, hasInFlightMedia } from "../../media/tools.js";
import { MediaConflictError } from "../../errors.js";
import { crudOperationLog, CrudServiceError, createLogger } from "#shared";

const logger = createLogger("asset_media_deletion");

/**
 * Strips query parameters, hash fragments, and host origins from a storage URL
 * so that signed tokens (`?token=...`) are never leaked in logs or dry-run reports.
 */
export function sanitizeStoragePath(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    const trimmed = rawUrl.trim();
    if (!trimmed) return "";
    try {
        if (/^https?:\/\//i.test(trimmed)) {
            const parsed = new URL(trimmed);
            return parsed.pathname || "";
        }
    } catch {
        // Fallback to query/hash stripping below
    }
    return trimmed.split(/[?#]/)[0];
}

export class AssetMediaDeletionService {
    constructor({ db, storageService, authService }) {
        this.db = db;
        this.storageService = storageService;
        this.authService = authService;
    }

    _assetRepo() {
        return this.db?.assets || this.db?.workflows;
    }

    _assetMediaRepo() {
        return this.db?.assetMedia || this.db?.workflowMedia;
    }

    async _deleteOrphanMedia(media) {
        if (!media?.id) return false;

        await this.db.media.deleteById(media.id);

        if (media.url && this.storageService?.deleteByUrl) {
            await this.storageService.deleteByUrl(media.url).catch((storageErr) => {
                logger.warn(
                    {
                        mediaId: media.id,
                        storagePath: sanitizeStoragePath(media.url),
                        message: storageErr.message,
                    },
                    "orphan media: storage delete notice"
                );
            });
        }

        return true;
    }

    /**
     * Checks whether an asset currently owns any in-flight media (processing/pending/queued/etc.)
     * and throws MediaConflictError (409, MEDIA_PROCESSING) before any mutation occurs.
     */
    async assertAssetMediaNotInFlight(assetId) {
        if (!assetId) return;

        const assetMediaRepo = this._assetMediaRepo();
        let statusItems = null;
        if (typeof assetMediaRepo?.findMediaStatusesByAssetIds === "function") {
            const statusMap = await assetMediaRepo.findMediaStatusesByAssetIds([assetId]);
            statusItems = statusMap instanceof Map ? (statusMap.get(assetId) || []) : [];
        } else if (typeof assetMediaRepo?.findByAsset === "function") {
            const rows = await assetMediaRepo.findByAsset(assetId);
            statusItems = Array.isArray(rows) ? rows : [];
        }

        if (hasInFlightMedia(statusItems)) {
            throw new MediaConflictError("Cannot delete asset while media is still processing", {
                context: { assetId, workflowId: assetId },
            });
        }
    }

    /**
     * Removes every asset_media link for an asset. Does not delete the asset itself.
     * Media that still belongs to another entity is kept; true orphans are deleted (row + storage).
     */
    async releaseAssetMedia({ assetId, workflowId } = {}) {
        const targetAssetId = assetId || workflowId;
        if (!targetAssetId) {
            return { unlinkedMediaIds: [], deletedOrphanIds: [] };
        }

        await this.assertAssetMediaNotInFlight(targetAssetId);

        const assetMediaRepo = this._assetMediaRepo();
        const assetRepo = this._assetRepo();

        let mediaItems = [];
        if (typeof assetMediaRepo?.findByAsset === "function") {
            const rawItems = await assetMediaRepo.findByAsset(targetAssetId).catch(() => []);
            mediaItems = (rawItems || []).map((m) => (m && !m.id && m.media_id ? { ...m, id: m.media_id } : m));
        }

        const unlinkedMediaIds = [...new Set(mediaItems.map((m) => m.id).filter(Boolean))];

        if (assetRepo?.updatePrimaryMedia) {
            await assetRepo.updatePrimaryMedia(targetAssetId, null).catch(() => null);
        }

        const deletedOrphanIds = [];

        if (typeof assetMediaRepo?.unlinkAndReapOrphan === "function") {
            for (const media of mediaItems) {
                if (!media?.id) continue;
                const reapParams = {
                    assetId: targetAssetId,
                    workflowId: targetAssetId,
                    mediaId: media.id,
                    ...(this.db.characterMedia ? { characterMediaRepo: this.db.characterMedia } : {}),
                    ...(this.db.elementMedia ? { elementMediaRepo: this.db.elementMedia } : {}),
                };
                const reapResult = await assetMediaRepo.unlinkAndReapOrphan(reapParams);
                if (reapResult?.unlinked) {
                    let isOrphan = Boolean(reapResult.is_orphan);
                    if (isOrphan && (this.db.characterMedia || this.db.elementMedia)) {
                        const entityLinks = await this._countEntityJunctionLinks(media.id, { failClosed: true });
                        if (entityLinks > 0) {
                            isOrphan = false;
                        }
                    }
                    if (isOrphan) {
                        deletedOrphanIds.push(media.id);
                        if (this.db.media?.deleteById) {
                            await this.db.media.deleteById(media.id).catch(() => null);
                        }
                        const storageUrl = reapResult.storage_url || media.url;
                        if (storageUrl && this.storageService?.deleteByUrl) {
                            await this.storageService.deleteByUrl(storageUrl).catch((storageErr) => {
                                logger.warn(
                                    { mediaId: media.id, storagePath: sanitizeStoragePath(storageUrl), message: storageErr.message },
                                    "releaseAssetMedia: storage delete notice"
                                );
                            });
                        }
                    }
                }
            }
            if (assetMediaRepo?.unlinkByAsset) {
                await assetMediaRepo.unlinkByAsset(targetAssetId).catch(() => null);
            }
            return { unlinkedMediaIds, deletedOrphanIds };
        }

        // Fallback for minimal mock harnesses without unlinkAndReapOrphan
        if (assetMediaRepo?.unlinkByAsset) {
            await assetMediaRepo.unlinkByAsset(targetAssetId);
        }
        for (const media of mediaItems) {
            if (!media?.id) continue;
            const remainingLinks = await this._countAllJunctionLinks(media.id, { failClosed: true });
            if (remainingLinks > 0) continue;
            await this._deleteOrphanMedia(media);
            deletedOrphanIds.push(media.id);
        }

        return { unlinkedMediaIds, deletedOrphanIds };
    }

    /**
     * Read-only dry-run utility that inspects candidate media rows against `asset_media`,
     * `character_media`, and `element_media` and lists candidate orphan media IDs and sanitized paths.
     */
    async scanOrphanMediaDryRun({ projectId = null, limit = 500 } = {}) {
        let candidates = [];

        if (typeof this.db.media?.listAll === "function") {
            candidates = await this.db.media.listAll({ projectId, limit }).catch(() => []);
        } else if (projectId && typeof this.db.media?.findByProject === "function") {
            const res = await this.db.media.findByProject(projectId, { limit }).catch(() => []);
            candidates = Array.isArray(res) ? res : (res?.data || []);
        }

        const orphanMediaIds = [];
        const orphanStoragePaths = [];

        for (const media of candidates) {
            if (!media?.id) continue;
            const linkCount = await this._countAllJunctionLinks(media.id, { failClosed: true });
            if (linkCount === 0) {
                orphanMediaIds.push(media.id);
                if (media.url) {
                    const cleanPath = sanitizeStoragePath(media.url);
                    if (cleanPath) orphanStoragePaths.push(cleanPath);
                }
            }
        }

        return {
            dryRun: true,
            orphanMediaIds,
            orphanStoragePaths,
            count: orphanMediaIds.length,
        };
    }

    /**
     * Delete a single media record from an asset, clean up its storage file when orphaned,
     * and clean up empty asset containers or clear primary pointer.
     */
    async deleteMedia({ mediaId, assetId = null, workflowId = null, userId, req = null } = {}) {
        const targetAssetId = assetId || workflowId;
        const traceId = randomUUID();
        const start = Date.now();
        const assetRepo = this._assetRepo();
        const assetMediaRepo = this._assetMediaRepo();

        crudOperationLog({ traceId, operation: "deleteMedia", mediaId, assetId: targetAssetId });

        try {
            if (!mediaId) {
                throw new CrudServiceError("media_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "deleteMedia",
                });
            }

            if (userId && this.authService?.verifyMediaOwnership) {
                const mediaAuthorized = await this.authService.verifyMediaOwnership(mediaId, userId, req).catch(() => false);
                if (!mediaAuthorized) {
                    crudOperationLog({
                        traceId,
                        operation: "deleteMedia",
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
                        operation: "deleteMedia",
                    });
                }
            }

            if (!targetAssetId) {
                throw new CrudServiceError("asset_id is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "deleteMedia",
                });
            }

            if (userId && this.authService?.verifyAssetOwnership) {
                const assetAuthorized = await this.authService.verifyAssetOwnership(targetAssetId, userId, req).catch(() => false);
                if (!assetAuthorized) {
                    crudOperationLog({
                        traceId,
                        operation: "deleteMedia",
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
                        operation: "deleteMedia",
                    });
                }
            }

            const mediaRec = await this.db.media.findById(mediaId, "id, url, status");

            if (isMediaInFlight(mediaRec)) {
                throw new MediaConflictError("Cannot delete media while it is still processing", {
                    context: { mediaId, assetId: targetAssetId, workflowId: targetAssetId, status: mediaRec?.status },
                });
            }

            const existingLinks = assetMediaRepo?.findByMedia
                ? await assetMediaRepo.findByMedia(mediaId).catch(() => [])
                : [];
            const affectedAssetIds = [
                ...new Set(
                    existingLinks
                        .map((row) => row?.asset_id || row?.assetId || row?.workflow_id || row?.workflowId)
                        .filter(Boolean)
                ),
            ];

            if (typeof assetMediaRepo?.unlinkAndReapOrphan !== "function") {
                throw new CrudServiceError("Media deletion service temporarily unavailable: atomic cleanup RPC is not installed", {
                    statusCode: 503,
                    errorCode: "SERVICE_UNAVAILABLE",
                    traceId,
                    operation: "deleteMedia",
                });
            }

            let reapResult;
            try {
                reapResult = await assetMediaRepo.unlinkAndReapOrphan({
                    assetId: targetAssetId,
                    workflowId: targetAssetId,
                    mediaId,
                    ...(this.db.characterMedia ? { characterMediaRepo: this.db.characterMedia } : {}),
                    ...(this.db.elementMedia ? { elementMediaRepo: this.db.elementMedia } : {}),
                });
            } catch (err) {
                if (err.code === "RPC_UNAVAILABLE" || err.statusCode === 503) {
                    throw new CrudServiceError("Media deletion service temporarily unavailable: atomic cleanup RPC is not installed", {
                        statusCode: 503,
                        errorCode: "SERVICE_UNAVAILABLE",
                        traceId,
                        operation: "deleteMedia",
                    });
                }
                throw err;
            }

            if (!reapResult?.unlinked) {
                return { deleted: false, media: null, workflow_deleted: false, next_primary_media_id: null };
            }

            let isOrphan = Boolean(reapResult.is_orphan);
            if (isOrphan && (this.db.characterMedia || this.db.elementMedia)) {
                const entityLinks = await this._countEntityJunctionLinks(mediaId, { failClosed: true });
                if (entityLinks > 0) isOrphan = false;
            }
            const storageUrlToDelete = reapResult.storage_url || mediaRec?.url || null;

            if (!isOrphan) {
                crudOperationLog({
                    traceId,
                    operation: "deleteMedia",
                    status: "ok",
                    durationMs: Date.now() - start,
                    mediaId,
                    assetId: targetAssetId,
                    assetDeleted: false,
                    note: "media preserved — still linked elsewhere",
                });

                let assetDeleted = false;
                if (targetAssetId && assetRepo) {
                    const remainingMedia = assetMediaRepo?.findByAsset
                        ? await assetMediaRepo.findByAsset(targetAssetId).catch(() => [])
                        : [];
                    if (remainingMedia.length === 0) {
                        if (assetRepo?.deleteById) {
                            await assetRepo.deleteById(targetAssetId).catch((err) => {
                                logger.warn({ assetId: targetAssetId, message: err.message }, "deleteMedia: delete asset notice");
                            });
                            assetDeleted = true;
                        }
                    } else if (assetRepo?.updatePrimaryMedia) {
                        const currentPrimary = await assetMediaRepo?.getPrimaryMedia?.(targetAssetId).catch(() => null);
                        const currentPrimaryId = currentPrimary?.media_id || currentPrimary?.id || null;
                        if (currentPrimaryId === mediaId) {
                            await assetRepo.updatePrimaryMedia(targetAssetId, null).catch(() => null);
                        }
                    }
                }

                return { deleted: false, media: null, workflow_deleted: assetDeleted, next_primary_media_id: null };
            }

            let deleted = null;
            if (this.db.media?.deleteById) {
                deleted = await this.db.media.deleteById(mediaId).catch(() => null);
            }

            if (storageUrlToDelete && this.storageService?.deleteByUrl) {
                await this.storageService.deleteByUrl(storageUrlToDelete).catch((storageErr) => {
                    logger.warn(
                        { mediaId, storagePath: sanitizeStoragePath(storageUrlToDelete), message: storageErr.message },
                        "deleteMedia: storage delete notice"
                    );
                });
            }

            let assetDeleted = false;
            for (const id of affectedAssetIds) {
                const remainingMedia =
                    typeof assetMediaRepo?.findByAsset === "function"
                        ? await assetMediaRepo.findByAsset(id).catch(() => [])
                        : [];

                if (!remainingMedia || remainingMedia.length === 0) {
                    if (assetRepo?.deleteById) {
                        await assetRepo.deleteById(id).catch((err) => {
                            logger.warn({ assetId: id, message: err.message }, "deleteMedia: delete asset notice");
                        });
                    }
                    assetDeleted = true;
                } else {
                    if (assetMediaRepo?.clearPrimaryMedia) {
                        await assetMediaRepo.clearPrimaryMedia({ assetId: id, workflowId: id }).catch(() => null);
                    }
                    if (assetRepo?.updatePrimaryMedia) {
                        await assetRepo.updatePrimaryMedia(id, null).catch(() => null);
                    }
                }
            }

            crudOperationLog({ traceId, operation: "deleteMedia", status: "ok", durationMs: Date.now() - start, mediaId, assetDeleted });

            return {
                deleted: true,
                media: deleted,
                workflow_deleted: assetDeleted,
                next_primary_media_id: null,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "deleteMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    async _countEntityJunctionLinks(mediaId, { failClosed = false } = {}) {
        if (!mediaId) return 0;
        let total = 0;
        for (const repo of [this.db.characterMedia, this.db.elementMedia]) {
            if (!repo) continue;
            try {
                if (typeof repo.countLinksForMedia === "function") {
                    total += Number(await repo.countLinksForMedia(mediaId)) || 0;
                } else if (typeof repo.findByMedia === "function") {
                    const rows = await repo.findByMedia(mediaId);
                    total += Array.isArray(rows) ? rows.length : 0;
                }
            } catch (err) {
                logger.warn({ mediaId, message: err?.message }, "AssetMediaDeletionService: entity junction link count failed");
                if (failClosed) return 1;
            }
        }
        return total;
    }

    async _countAllJunctionLinks(mediaId, { failClosed = false } = {}) {
        if (!mediaId) return 0;
        const assetMediaRepo = this._assetMediaRepo();
        const hasEntityRepos = Boolean(this.db.characterMedia || this.db.elementMedia);
        let assetCount = 0;
        try {
            if (typeof assetMediaRepo?.countLinksForMedia === "function") {
                assetCount = hasEntityRepos
                    ? Number(await assetMediaRepo.countLinksForMedia(mediaId, { assetOnly: true })) || 0
                    : Number(await assetMediaRepo.countLinksForMedia(mediaId)) || 0;
            } else if (typeof assetMediaRepo?.findByMedia === "function") {
                const links = await assetMediaRepo.findByMedia(mediaId);
                assetCount = Array.isArray(links) ? links.length : 0;
            }
        } catch (err) {
            logger.warn({ mediaId, message: err?.message }, "AssetMediaDeletionService: asset junction link count failed");
            if (failClosed) return 1;
        }
        const entityCount = hasEntityRepos ? await this._countEntityJunctionLinks(mediaId, { failClosed }) : 0;
        return assetCount + entityCount;
    }
}

export default AssetMediaDeletionService;
