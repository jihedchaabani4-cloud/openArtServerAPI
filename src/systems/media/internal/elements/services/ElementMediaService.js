/**
 * @owns System 4 (Media — Elements Module)
 * ElementMediaService
 * Canonical owner of standalone Element media lifecycle, storage uploads, and `element_media` rows.
 *
 * Clean Architecture Boundary:
 *   - Authorizes exclusively via OwnershipService (`assertOwns("element", ...)` / `assertOwns("media", ...)`).
 *   - Coordinates with MediaUploadService for stateless upload & policy validation.
 *   - Attaches, switches covers, and reaps media exclusively via `db.elementMedia` (atomic Postgres RPCs).
 *   - Enforces flat ELEMENT_MAX_MEDIA = 6 total fail-fast and atomically across ALL element images (ZERO `role`).
 *   - Explicit `is_cover` cover flag (no auto-promotion when cover is deleted).
 *   - Zero reads/writes to `public.workflow` or `public.workflow_media`.
 */

import { randomUUID } from "node:crypto";
import { crudOperationLog, CrudServiceError, envConfig } from "#shared";
import { ELEMENT_REFERENCE_UPLOAD_POLICY } from "../policies.js";
import { assertOwns as defaultAssertOwns } from "#identity/tools";
import { elementMediaRepository } from "../db/ElementMediaRepository.js";
import { ElementsError, isElementMediaQuotaError } from "../errors.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getElementMaxMedia() {
    return envConfig.elementMaxMedia;
}

function buildUploadedMediaPayload(uploadedFile, projectId) {
    return {
        project_id: projectId || null,
        url: uploadedFile.url,
        step_id: "upload",
        width: uploadedFile.width,
        height: uploadedFile.height,
        status: "success",
        ...(uploadedFile.media_type !== undefined || uploadedFile.mediaType !== undefined
            ? { media_type: uploadedFile.media_type ?? uploadedFile.mediaType }
            : {}),
        ...(uploadedFile.mime_type !== undefined || uploadedFile.mimeType !== undefined
            ? { mime_type: uploadedFile.mime_type ?? uploadedFile.mimeType }
            : {}),
        ...(uploadedFile.file_size !== undefined || uploadedFile.sizeBytes !== undefined || uploadedFile.size !== undefined
            ? { file_size: uploadedFile.file_size ?? uploadedFile.sizeBytes ?? uploadedFile.size }
            : {}),
        ...(uploadedFile.duration_ms !== undefined || uploadedFile.durationMs !== undefined
            ? { duration_ms: uploadedFile.duration_ms ?? uploadedFile.durationMs }
            : {}),
        ...(uploadedFile.fps !== undefined ? { fps: uploadedFile.fps } : {}),
        ...(uploadedFile.has_audio !== undefined || uploadedFile.hasAudio !== undefined
            ? { has_audio: uploadedFile.has_audio ?? uploadedFile.hasAudio }
            : {}),
        ...(uploadedFile.codec !== undefined ? { codec: uploadedFile.codec } : {}),
        ...(uploadedFile.thumbnail_url !== undefined || uploadedFile.thumbnailUrl !== undefined
            ? { thumbnail_url: uploadedFile.thumbnail_url ?? uploadedFile.thumbnailUrl }
            : {}),
    };
}

export class ElementMediaService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db                 - Repository map (db.elements, db.elementMedia, db.media)
     * @param {Object} [deps.storageService]   - StorageService instance
     * @param {Object} deps.mediaUploadService - MediaUploadService instance (upload, discard)
     * @param {Function} [deps.assertOwns]     - Ownership assertion function (defaults to #identity/tools assertOwns)
     */
    constructor({
        db,
        storageService = null,
        mediaUploadService,
        assertOwns = defaultAssertOwns,
    } = {}) {
        if (!db) {
            throw new ElementsError("ELEMENTS_CONFIGURATION_ERROR", "ElementMediaService requires db", {
                statusCode: 500,
                category: "SERVER_FAULT",
            });
        }
        if (!mediaUploadService || typeof mediaUploadService.upload !== "function") {
            throw new ElementsError(
                "ELEMENTS_CONFIGURATION_ERROR",
                "ElementMediaService requires mediaUploadService with an upload method",
                { statusCode: 500, category: "SERVER_FAULT" }
            );
        }

        this.db = db;
        this.storageService = storageService;
        this.mediaUploadService = mediaUploadService;
        this.assertOwns = assertOwns || defaultAssertOwns;
    }

    _getElementMediaRepo() {
        return this.db?.elementMedia || elementMediaRepository;
    }

    async _discardStorageKeys(keys = [], { traceId, elementId } = {}) {
        const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
        if (uniqueKeys.length === 0 || typeof this.mediaUploadService?.discard !== "function") return;
        await this.mediaUploadService.discard(uniqueKeys).catch((err) => {
            crudOperationLog({
                traceId,
                operation: "ElementMediaService:discardStorage",
                status: "warning",
                elementId,
                storageKeys: uniqueKeys,
                message: err?.message,
            });
        });
    }

    async _assertOwnedElement({ elementId, userId, projectId = null, traceId, operation }) {
        let element = null;
        try {
            if (this.db.elements?.resolveRecord) {
                element = await this.db.elements.resolveRecord(elementId);
            } else if (this.db.elements?.findById) {
                element = await this.db.elements.findById(elementId);
            }
        } catch {
            element = null;
        }

        if (!element) {
            throw new CrudServiceError(`Element not found: ${elementId}`, {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                traceId,
                operation,
            });
        }

        try {
            await this.assertOwns("element", element.id || elementId, userId);
        } catch (err) {
            if (err?.statusCode === 404 || err?.statusCode === 403) {
                throw new CrudServiceError(`Element not found: ${elementId}`, {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation,
                });
            }
            throw err;
        }

        if (projectId && element.project_id && element.project_id !== projectId) {
            throw new CrudServiceError(`Element not found: ${elementId}`, {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                traceId,
                operation,
            });
        }

        return element;
    }

    async _resolveOwnedSourceMedia({ mediaId, userId, projectId = null, traceId, operation }) {
        let sourceMedia = null;
        if (this.db.media?.findById) {
            sourceMedia = await this.db.media.findById(mediaId).catch(() => null);
        }
        if (!sourceMedia && this.db.media?.findMediaByIdOrAsset) {
            sourceMedia = await this.db.media.findMediaByIdOrAsset(mediaId).catch(() => null);
        }
        if (!sourceMedia && this.db.media?.findMediaByIdOrWorkflow) {
            sourceMedia = await this.db.media.findMediaByIdOrWorkflow(mediaId).catch(() => null);
        }
        if (!sourceMedia && this.db.media?.findByAsset) {
            const assetMedia = await this.db.media.findByAsset(mediaId).catch(() => []);
            sourceMedia = assetMedia.find((m) => m?.url && m.status !== "failed") || assetMedia[0] || null;
        }
        if (!sourceMedia && this.db.media?.findByWorkflow) {
            const wfMedia = await this.db.media.findByWorkflow(mediaId).catch(() => []);
            sourceMedia = wfMedia.find((m) => m?.url && m.status !== "failed") || wfMedia[0] || null;
        }
        if (!sourceMedia) {
            throw new CrudServiceError("Media not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                traceId,
                operation,
            });
        }

        try {
            await this.assertOwns("media", sourceMedia.id || mediaId, userId);
        } catch (err) {
            if (err?.statusCode === 404 || err?.statusCode === 403) {
                throw new CrudServiceError("Media not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation,
                });
            }
            throw err;
        }

        if (projectId && sourceMedia.project_id && sourceMedia.project_id !== projectId) {
            throw new CrudServiceError("Media not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                traceId,
                operation,
            });
        }

        return sourceMedia;
    }

    async _determineShouldBeCover(elementId) {
        if (!elementId) return false;
        try {
            const existingCover = await this._getElementMediaRepo().getCoverMedia(elementId);
            return !existingCover;
        } catch {
            return false;
        }
    }

    /**
     * Atomically set the cover media for an element via `set_element_cover_media`.
     */
    async setElementCover({ elementId, mediaId }) {
        if (!elementId || !mediaId) return null;
        return this._getElementMediaRepo().setCoverMedia(elementId, mediaId);
    }

    /**
     * Atomically clear the cover media for an element.
     */
    async clearElementCover({ elementId }) {
        if (!elementId) return null;
        return this._getElementMediaRepo().clearCoverMedia(elementId);
    }

    /**
     * Atomically claim cover if no cover exists for this element.
     * Enforces "first successful attachment wins" rule without replacing existing Cover.
     */
    async setCoverIfNone({ elementId, mediaId }) {
        if (!elementId || !mediaId) return false;
        const repo = this._getElementMediaRepo();
        if (typeof repo?.setCoverMediaIfNone === "function") {
            return repo.setCoverMediaIfNone(elementId, mediaId);
        }
        const shouldBeCover = await this._determineShouldBeCover(elementId);
        if (shouldBeCover) {
            await this.setElementCover({ elementId, mediaId });
            return true;
        }
        return false;
    }

    /**
     * Pre-upload capacity check — authoritative backend guard.
     * Counts ALL rows in `element_media` for this element (flat max 6 total).
     * Throws CrudServiceError (400 LIMIT_EXCEEDED) if `currentCount + incomingCount > maxAllowed`.
     * Throws CrudServiceError (404 NOT_FOUND) for cross-tenant access attempts.
     */
    async assertUploadAllowed({ elementId, userId, incomingCount = 1 } = {}) {
        const traceId = randomUUID();
        if (!elementId) {
            throw new CrudServiceError("Element ID is required", {
                statusCode: 400,
                errorCode: "VALIDATION_ERROR",
                traceId,
                operation: "assertUploadAllowed",
            });
        }

        if (!userId || userId === "anonymous") {
            throw new CrudServiceError("Authentication required", {
                statusCode: 401,
                errorCode: "UNAUTHORIZED",
                traceId,
                operation: "assertUploadAllowed",
            });
        }

        const element = await this._assertOwnedElement({
            elementId,
            userId,
            traceId,
            operation: "assertUploadAllowed",
        });

        const resolvedElementId = element.id || elementId;
        const maxAllowed = getElementMaxMedia();
        const existingLinks = await (this._getElementMediaRepo().findByElement?.(resolvedElementId) || []);
        const currentCount = Array.isArray(existingLinks) ? existingLinks.length : 0;
        const normalizedIncoming = Math.max(1, Number(incomingCount) || 1);
        const remainingSlots = Math.max(0, maxAllowed - currentCount);

        if (currentCount + normalizedIncoming > maxAllowed) {
            throw new CrudServiceError(`Maximum ${maxAllowed} reference images allowed per element`, {
                statusCode: 400,
                errorCode: "LIMIT_EXCEEDED",
                traceId,
                operation: "assertUploadAllowed",
                details: { currentCount, incomingCount: normalizedIncoming, maxAllowed, remainingSlots },
            });
        }

        return {
            allowed: true,
            currentCount,
            maxAllowed,
            remainingSlots,
            elementId: resolvedElementId,
        };
    }

    /**
     * Add a single reference image to an existing standalone element (flat max 6 total, autoCover: true).
     */
    async addReferenceMedia({ elementId, source, imageUrl, file, mediaId, projectId, userId }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "addReferenceMedia", elementId });

        let uploadedStorageKey = null;
        let createdMediaId = null;
        let linkCreatedInCall = false;
        let resolvedElementId = elementId;

        try {
            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "addReferenceMedia",
                });
            }

            if (!elementId || !UUID_REGEX.test(elementId)) {
                throw new CrudServiceError(`Invalid element ID: "${elementId}" — must be a valid UUID`, {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "addReferenceMedia",
                });
            }

            const inputSource = file || mediaId || imageUrl || source;
            if (!inputSource) {
                throw new CrudServiceError("Image file, mediaId, or imageUrl is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "addReferenceMedia",
                });
            }

            const element = await this._assertOwnedElement({
                elementId,
                userId,
                projectId,
                traceId,
                operation: "addReferenceMedia",
            });
            resolvedElementId = element.id || elementId;
            const effectiveProjectId = projectId || element.project_id || null;
            const elemMediaRepo = this._getElementMediaRepo();

            const maxAllowed = getElementMaxMedia();
            const existingLinks = await (elemMediaRepo.findByElement?.(resolvedElementId) || []);
            const currentCount = Array.isArray(existingLinks) ? existingLinks.length : 0;
            const remaining = maxAllowed - currentCount;

            if (remaining <= 0) {
                throw new CrudServiceError(`Maximum ${maxAllowed} reference images allowed per element`, {
                    statusCode: 400,
                    errorCode: "LIMIT_EXCEEDED",
                    traceId,
                    operation: "addReferenceMedia",
                    details: { currentCount, maxAllowed, remainingSlots: 0 },
                });
            }

            let targetMedia = null;
            if (mediaId) {
                targetMedia = await this._resolveOwnedSourceMedia({
                    mediaId,
                    userId,
                    projectId: effectiveProjectId,
                    traceId,
                    operation: "addReferenceMedia",
                });
            } else {
                // New upload source: strictly enforce policy folder, ignoring any client folder parameter
                const uploadResult = await this.mediaUploadService.upload({
                    files: [inputSource],
                    policy: ELEMENT_REFERENCE_UPLOAD_POLICY,
                    maxFiles: remaining,
                    userId,
                });

                const uploadedFile = (uploadResult?.uploaded || uploadResult?.files || [])[0];
                if (!uploadedFile?.url) {
                    throw new CrudServiceError("Upload failed to produce any file", {
                        statusCode: 500,
                        errorCode: "UPLOAD_FAILED",
                        traceId,
                        operation: "addReferenceMedia",
                    });
                }
                uploadedStorageKey = uploadedFile.storageKey || null;

                targetMedia = await this.db.media.createMedia(
                    buildUploadedMediaPayload(uploadedFile, effectiveProjectId)
                );
                createdMediaId = targetMedia?.id || null;
            }

            let attachRes;
            try {
                attachRes = await elemMediaRepo.attachMedia({
                    elementId: resolvedElementId,
                    mediaId: targetMedia.id,
                    maxAllowed,
                    autoCover: true,
                });
            } catch (attachErr) {
                if (isElementMediaQuotaError(attachErr)) {
                    throw new CrudServiceError(`Maximum ${maxAllowed} reference images allowed per element`, {
                        statusCode: 400,
                        errorCode: "LIMIT_EXCEEDED",
                        traceId,
                        operation: "addReferenceMedia",
                    });
                }
                throw attachErr;
            }
            linkCreatedInCall = attachRes?.is_existing !== true;
            const isCover = Boolean(attachRes?.is_cover === true);

            crudOperationLog({
                traceId,
                operation: "addReferenceMedia",
                status: "ok",
                durationMs: Date.now() - start,
                elementId: resolvedElementId,
                mediaId: targetMedia.id,
            });

            return {
                ok: true,
                media: {
                    ...targetMedia,
                    element_id: resolvedElementId,
                    elementId: resolvedElementId,
                    step_id: targetMedia.step_id || "upload",
                    is_cover: isCover,
                    isCover,
                },
                url: targetMedia.url,
            };
        } catch (err) {
            const elemMediaRepo = this._getElementMediaRepo();
            let mediaConfirmedDeleted = !createdMediaId;

            if (linkCreatedInCall && createdMediaId && typeof elemMediaRepo.unlinkAndReapOrphan === "function") {
                const unlinkRes = await elemMediaRepo
                    .unlinkAndReapOrphan(resolvedElementId, createdMediaId)
                    .catch(() => null);
                if (unlinkRes?.unlinked === true && unlinkRes?.is_orphan === true) {
                    mediaConfirmedDeleted = true;
                }
            }

            if (createdMediaId && typeof this.db.media?.deleteById === "function") {
                const deletedOk = await this.db.media
                    .deleteById(createdMediaId)
                    .then(() => true)
                    .catch(() => false);
                if (deletedOk === true) {
                    mediaConfirmedDeleted = true;
                }
            }

            if (uploadedStorageKey && mediaConfirmedDeleted === true) {
                await this._discardStorageKeys([uploadedStorageKey], { traceId, elementId: resolvedElementId });
            }

            crudOperationLog({
                traceId,
                operation: "addReferenceMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Remove a reference image from an element using 3-table safe orphan reaping.
     * Preserves zero auto-promotion when the active cover is deleted (`cover_media_id` becomes null).
     */
    async removeReferenceMedia({ elementId, mediaId, userId }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "removeReferenceMedia", elementId, mediaId });

        try {
            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "removeReferenceMedia",
                });
            }

            if (!mediaId) {
                throw new CrudServiceError("mediaId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "removeReferenceMedia",
                });
            }

            const element = await this._assertOwnedElement({
                elementId,
                userId,
                traceId,
                operation: "removeReferenceMedia",
            });
            const resolvedElementId = element.id || elementId;
            const elemMediaRepo = this._getElementMediaRepo();

            // Atomic 3-table cross-junction unlink and orphan reaping protocol
            const reapResult = await elemMediaRepo.unlinkAndReapOrphan(resolvedElementId, mediaId);
            if (reapResult?.unlinked === true && reapResult.is_orphan === true && reapResult.storage_url) {
                if (this.storageService?.deleteByUrl) {
                    await this.storageService.deleteByUrl(reapResult.storage_url).catch((err) => {
                        crudOperationLog({
                            traceId,
                            operation: "removeReferenceMedia:storageDelete",
                            status: "warning",
                            elementId: resolvedElementId,
                            mediaId,
                            message: err.message,
                        });
                    });
                }
            }

            crudOperationLog({
                traceId,
                operation: "removeReferenceMedia",
                status: "ok",
                durationMs: Date.now() - start,
                elementId: resolvedElementId,
                mediaId,
            });

            return { ok: true, deletedMediaId: mediaId };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "removeReferenceMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }
}

export default ElementMediaService;
