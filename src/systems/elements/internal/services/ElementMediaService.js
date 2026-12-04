/**
 * @owns System 7: Elements
 * ElementMediaService
 * Canonical owner of standalone Element media lifecycle, storage uploads, and `element_media` rows.
 *
 * Clean Architecture Boundary:
 *   - Authorizes exclusively via OwnershipService (`assertOwns("element", ...)` / `assertOwns("media", ...)`).
 *   - Coordinates with MediaUploadService for stateless upload & policy validation.
 *   - Attaches, switches covers, and reaps media exclusively via `db.elementMedia` (atomic T1 RPCs).
 *   - Enforces ELEMENT_MAX_MEDIA = 6 fail-fast and atomically on `role === "detail"` attachments.
 *   - Zero reads/writes to `public.workflow` or `public.workflow_media`.
 */

import { randomUUID } from "node:crypto";
import { crudOperationLog, CrudServiceError, envConfig } from "#shared";
import {
    ELEMENT_REFERENCE_UPLOAD_POLICY,
    ELEMENT_SHEET_UPLOAD_POLICY,
} from "#media/tools";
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
        if (!sourceMedia && this.db.media?.findMediaByIdOrWorkflow) {
            sourceMedia = await this.db.media.findMediaByIdOrWorkflow(mediaId).catch(() => null);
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

    async _determineShouldBePrimary(elementId) {
        if (!elementId) return false;
        try {
            const existingPrimary = await this._getElementMediaRepo().getPrimaryMedia(elementId);
            return !existingPrimary;
        } catch {
            return false;
        }
    }

    /**
     * Atomically set the primary cover media for an element via `set_element_primary_media`.
     */
    async setElementCover({ elementId, workflowId, mediaId }) {
        const targetId = elementId || workflowId;
        if (!targetId || !mediaId) return null;
        return this._getElementMediaRepo().setPrimaryMedia(targetId, mediaId);
    }

    /**
     * Atomically clear the primary cover media for an element.
     */
    async clearElementCover({ elementId, workflowId }) {
        const targetId = elementId || workflowId;
        if (!targetId) return null;
        return this._getElementMediaRepo().clearPrimaryMedia(targetId);
    }

    /**
     * Atomically claim cover if no cover exists for this element.
     * Enforces "first successful attachment wins" rule without replacing existing Cover.
     */
    async setCoverIfNone({ elementId, workflowId, mediaId }) {
        const targetId = elementId || workflowId;
        if (!targetId || !mediaId) return false;
        const repo = this._getElementMediaRepo();
        if (typeof repo?.setPrimaryMediaIfNone === "function") {
            return repo.setPrimaryMediaIfNone(targetId, mediaId);
        }
        const shouldBePrimary = await this._determineShouldBePrimary(targetId);
        if (shouldBePrimary) {
            await this.setElementCover({ elementId: targetId, mediaId });
            return true;
        }
        return false;
    }

    /**
     * Pre-upload capacity check — authoritative backend guard.
     * Returns capacity metrics if upload is allowed.
     * Throws CrudServiceError (400 LIMIT_EXCEEDED) if the element is full.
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
        const currentCount = Array.isArray(existingLinks)
            ? existingLinks.filter((m) => m.role === "detail").length
            : 0;
        const remainingSlots = Math.max(0, maxAllowed - currentCount);

        if (currentCount >= maxAllowed) {
            throw new CrudServiceError(`Maximum ${maxAllowed} reference images allowed per element`, {
                statusCode: 400,
                errorCode: "LIMIT_EXCEEDED",
                traceId,
                operation: "assertUploadAllowed",
                details: { currentCount, maxAllowed, remainingSlots: 0 },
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
     * Add a single reference image to an existing standalone element (`element_media.role = "detail"`).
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
            const detailCount = Array.isArray(existingLinks)
                ? existingLinks.filter((m) => m.role === "detail").length
                : 0;
            const remaining = maxAllowed - detailCount;

            if (remaining <= 0) {
                throw new CrudServiceError(`Maximum ${maxAllowed} reference images allowed per element`, {
                    statusCode: 400,
                    errorCode: "LIMIT_EXCEEDED",
                    traceId,
                    operation: "addReferenceMedia",
                    details: { currentCount: detailCount, maxAllowed, remainingSlots: 0 },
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
                    role: "detail",
                    maxAllowed,
                    autoPrimary: true,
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

            const isPrimary = Boolean(attachRes?.is_primary === true);
            if (isPrimary && this.db.elements?.update) {
                await this.db.elements.update(resolvedElementId, { primary_media_id: targetMedia.id }).catch(() => null);
            }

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
                    role: "detail",
                    mediaRole: "detail",
                    step_id: targetMedia.step_id || "upload",
                    is_primary: isPrimary,
                    isPrimary,
                },
                url: targetMedia.url,
            };
        } catch (err) {
            const elemMediaRepo = this._getElementMediaRepo();
            let mediaConfirmedDeleted = !createdMediaId;

            if (linkCreatedInCall && createdMediaId && typeof elemMediaRepo.unlinkAndReapOrphan === "function") {
                const unlinkRes = await elemMediaRepo
                    .unlinkAndReapOrphan(resolvedElementId, createdMediaId, "detail")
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
            const reapResult = await elemMediaRepo.unlinkAndReapOrphan(resolvedElementId, mediaId, null);
            if (reapResult?.was_primary === true && this.db.elements?.update) {
                await this.db.elements.update(resolvedElementId, { primary_media_id: null }).catch(() => null);
            }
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

    /**
     * Attach a sheet media item to an element (`element_media.role = "sheet"`, `autoPrimary: false`).
     * Preserves keep-old quota isolation (sheet rows never consume the 6 detail slots).
     */
    async setSheetMedia({ elementId, source, imageUrl, file, mediaId, projectId, userId }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "setSheetMedia", elementId });

        let uploadedStorageKey = null;
        let createdMediaId = null;
        let attachedMediaId = null;
        let linkCreatedInCall = false;
        let primaryModified = false;
        let oldPrimary = null;
        let resolvedElementId = elementId;

        try {
            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "setSheetMedia",
                });
            }

            const inputSource = file || mediaId || imageUrl || source;
            if (!inputSource) {
                throw new CrudServiceError("Either file, mediaId, or imageUrl is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "setSheetMedia",
                });
            }

            const element = await this._assertOwnedElement({
                elementId,
                userId,
                projectId,
                traceId,
                operation: "setSheetMedia",
            });
            resolvedElementId = element.id || elementId;
            const effectiveProjectId = projectId || element.project_id || null;
            const elemMediaRepo = this._getElementMediaRepo();

            const existingPrimary = await elemMediaRepo.getPrimaryMedia?.(resolvedElementId).catch(() => null);
            oldPrimary = existingPrimary?.media_id || existingPrimary?.id || element.primary_media_id || null;

            let targetMedia = null;
            if (mediaId) {
                targetMedia = await this._resolveOwnedSourceMedia({
                    mediaId,
                    userId,
                    projectId: effectiveProjectId,
                    traceId,
                    operation: "setSheetMedia",
                });
            } else {
                const uploadResult = await this.mediaUploadService.upload({
                    files: [inputSource],
                    policy: ELEMENT_SHEET_UPLOAD_POLICY,
                    maxFiles: 1,
                    userId,
                });

                const uploadedFile = (uploadResult?.uploaded || uploadResult?.files || [])[0];
                if (!uploadedFile?.url) {
                    throw new CrudServiceError("Upload failed to produce any file", {
                        statusCode: 500,
                        errorCode: "UPLOAD_FAILED",
                        traceId,
                        operation: "setSheetMedia",
                    });
                }
                uploadedStorageKey = uploadedFile.storageKey || null;

                targetMedia = await this.db.media.createMedia(
                    buildUploadedMediaPayload(uploadedFile, effectiveProjectId)
                );
                createdMediaId = targetMedia?.id || null;
            }

            attachedMediaId = targetMedia.id;
            const attachRes = await elemMediaRepo.attachMedia({
                elementId: resolvedElementId,
                mediaId: targetMedia.id,
                role: "sheet",
                maxAllowed: null,
                autoPrimary: false,
            });
            linkCreatedInCall = attachRes?.is_existing !== true;

            if (this.db.elements?.update && targetMedia?.id) {
                await this.db.elements.update(resolvedElementId, { primary_media_id: targetMedia.id });
                primaryModified = true;
            }

            crudOperationLog({
                traceId,
                operation: "setSheetMedia",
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
                    role: "sheet",
                    mediaRole: "sheet",
                    url: targetMedia.url,
                },
                url: targetMedia.url,
            };
        } catch (err) {
            const elemMediaRepo = this._getElementMediaRepo();
            let mediaConfirmedDeleted = !createdMediaId;

            if (linkCreatedInCall && attachedMediaId && typeof elemMediaRepo.unlinkAndReapOrphan === "function") {
                const unlinkRes = await elemMediaRepo
                    .unlinkAndReapOrphan(resolvedElementId, attachedMediaId, "sheet")
                    .catch(() => null);
                if (createdMediaId && unlinkRes?.unlinked === true && unlinkRes?.is_orphan === true) {
                    mediaConfirmedDeleted = true;
                }
            }

            if (primaryModified && this.db.elements?.update) {
                await this.db.elements.update(resolvedElementId, { primary_media_id: oldPrimary || null }).catch(() => null);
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
                operation: "setSheetMedia",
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
