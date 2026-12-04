/**
 * @owns System 6: Characters
 * CharacterMediaService
 * Dedicated Domain Service owning standalone character media storage and `character_media` orchestration.
 * Handles turnaround body sheet uploads, detail reference images, and 3-table safe media cleanup.
 *
 * Architecture Boundary:
 *   - Authorizes exclusively via OwnershipService (`assertOwns("character", ...)` / `assertOwns("media", ...)`).
 *   - Uploads binary files exclusively via MediaUploadService (CHARACTER_SHEET_UPLOAD_POLICY / CHARACTER_DETAIL_UPLOAD_POLICY).
 *   - Attaches, promotes, and reaps media exclusively via `db.characterMedia` (atomic T1 RPCs).
 *   - Enforces CHARACTER_MAX_DETAIL_MEDIA = 5 fail-fast and atomically on detail attachments.
 *   - Zero reads/writes to `public.workflow` or `public.workflow_media`.
 */

import { randomUUID } from "node:crypto";
import { crudOperationLog, CrudServiceError, envConfig } from "#shared";
import {
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
} from "#media/tools";
import { assertOwns as defaultAssertOwns } from "#identity/tools";
import { characterMediaRepository } from "../db/CharacterMediaRepository.js";
import { CharactersError, isCharacterMediaQuotaError } from "../errors.js";

export const CHARACTER_MAX_DETAIL_MEDIA = envConfig.characterMaxDetailMedia;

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

export class CharacterMediaService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db                 - Repository map (db.characters, db.characterMedia, db.media)
     * @param {Object} deps.storageService     - StorageService instance for cleanup
     * @param {Object} deps.mediaUploadService - MediaUploadService instance (upload, discard)
     * @param {Function} [deps.assertOwns]     - Ownership assertion function (defaults to #identity/tools assertOwns)
     */
    constructor({ db, storageService, mediaUploadService, assertOwns = defaultAssertOwns } = {}) {
        if (!db) {
            throw new CharactersError("CHARACTERS_CONFIGURATION_ERROR", "CharacterMediaService requires db", {
                type: "PROGRAMMER",
                category: "SERVER_FAULT",
                statusCode: 500,
            });
        }
        if (!storageService) {
            throw new CharactersError("CHARACTERS_CONFIGURATION_ERROR", "CharacterMediaService requires storageService", {
                type: "PROGRAMMER",
                category: "SERVER_FAULT",
                statusCode: 500,
            });
        }
        if (!mediaUploadService || typeof mediaUploadService.upload !== "function") {
            throw new CharactersError(
                "CHARACTERS_CONFIGURATION_ERROR",
                "CharacterMediaService requires mediaUploadService with upload method",
                {
                    type: "PROGRAMMER",
                    category: "SERVER_FAULT",
                    statusCode: 500,
                }
            );
        }

        this.db = db;
        this.storageService = storageService;
        this.mediaUploadService = mediaUploadService;
        this.assertOwns = assertOwns || defaultAssertOwns;
    }

    _getCharMediaRepo() {
        return this.db?.characterMedia || characterMediaRepository;
    }

    async _discardStorageKeys(keys = [], { traceId, characterId } = {}) {
        const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
        if (uniqueKeys.length === 0 || typeof this.mediaUploadService?.discard !== "function") return;
        await this.mediaUploadService.discard(uniqueKeys).catch((err) => {
            crudOperationLog({
                traceId,
                operation: "CharacterMediaService:discardStorage",
                status: "warning",
                characterId,
                storageKeys: uniqueKeys,
                message: err?.message,
            });
        });
    }

    async _assertOwnedCharacter({ characterId, userId, projectId = null, traceId, operation }) {
        let ownedChar = null;
        try {
            ownedChar = await this.assertOwns("character", characterId, userId);
        } catch (err) {
            if (err?.statusCode === 404 || err?.statusCode === 403) {
                throw new CrudServiceError("Character not found", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation,
                });
            }
            throw err;
        }

        let charRecord = ownedChar && typeof ownedChar === "object" && ownedChar.id ? ownedChar : null;
        if (!charRecord && this.db.characters?.findByCharacterId) {
            charRecord = await this.db.characters.findByCharacterId(characterId).catch(() => null);
        }
        if (!charRecord && this.db.characters?.findById) {
            charRecord = await this.db.characters.findById(characterId).catch(() => null);
        }
        if (!charRecord) {
            throw new CrudServiceError("Character not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                traceId,
                operation,
            });
        }

        if (projectId && charRecord.project_id && charRecord.project_id !== projectId) {
            throw new CrudServiceError("Character not found", {
                statusCode: 404,
                errorCode: "NOT_FOUND",
                traceId,
                operation,
            });
        }

        return charRecord;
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

    /**
     * Set or upload the primary 3-view turnaround sheet media for a character.
     * Uploads via MediaUploadService (CHARACTER_SHEET_UPLOAD_POLICY) and attaches via `db.characterMedia` (role: "sheet").
     */
    async uploadSheetMedia({ characterId, mediaId, imageUrl, file, projectId, userId }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "uploadSheetMedia", characterId });

        let uploadedStorageKey = null;
        let createdMediaId = null;
        let attachedMediaId = null;
        let linkCreatedInCall = false;
        let primaryModified = false;
        let previousPrimaryId = null;
        let resolvedCharId = characterId;

        try {
            if (!characterId) {
                throw new CrudServiceError("characterId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "uploadSheetMedia",
                });
            }
            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "uploadSheetMedia",
                });
            }

            const charRecord = await this._assertOwnedCharacter({
                characterId,
                userId,
                projectId,
                traceId,
                operation: "uploadSheetMedia",
            });
            if (!mediaId && !imageUrl && !file) {
                throw new CrudServiceError("Either file, mediaId, or imageUrl is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "uploadSheetMedia",
                });
            }
            resolvedCharId = charRecord.id || characterId;
            const effectiveProjectId = projectId || charRecord.project_id || null;
            const charMediaRepo = this._getCharMediaRepo();

            const existingPrimary = await charMediaRepo.getPrimaryMedia?.(resolvedCharId).catch(() => null);
            previousPrimaryId = existingPrimary?.media_id || existingPrimary?.id || charRecord.primary_media_id || null;

            let targetMedia = null;
            if (file || imageUrl) {
                const uploadSource = file || imageUrl;
                const uploadRes = await this.mediaUploadService.upload({
                    files: [uploadSource],
                    policy: CHARACTER_SHEET_UPLOAD_POLICY,
                    maxFiles: 1,
                    userId,
                });
                const uploadedFile = (uploadRes?.uploaded || uploadRes?.files || [])[0];
                if (!uploadedFile?.url) {
                    throw new CrudServiceError("Upload failed to produce any file", {
                        statusCode: 500,
                        errorCode: "UPLOAD_FAILED",
                        traceId,
                        operation: "uploadSheetMedia",
                    });
                }
                uploadedStorageKey = uploadedFile.storageKey || null;

                targetMedia = await this.db.media.createMedia(
                    buildUploadedMediaPayload(uploadedFile, effectiveProjectId)
                );
                createdMediaId = targetMedia?.id || null;
            } else {
                targetMedia = await this._resolveOwnedSourceMedia({
                    mediaId,
                    userId,
                    projectId: effectiveProjectId,
                    traceId,
                    operation: "uploadSheetMedia",
                });
            }

            attachedMediaId = targetMedia.id;
            const attachRes = await charMediaRepo.attachMedia({
                characterId: resolvedCharId,
                mediaId: targetMedia.id,
                role: "sheet",
                maxAllowed: null,
                autoPrimary: true,
            });
            linkCreatedInCall = attachRes?.is_existing !== true;

            if (typeof charMediaRepo.setPrimaryMedia === "function") {
                await charMediaRepo.setPrimaryMedia(resolvedCharId, targetMedia.id);
                primaryModified = true;
            }

            if (this.db.characters?.updateCharacterFields) {
                await this.db.characters.updateCharacterFields(resolvedCharId, {
                    status: "completed",
                    primary_media_id: targetMedia.id,
                });
            }

            crudOperationLog({
                traceId,
                operation: "uploadSheetMedia",
                status: "ok",
                durationMs: Date.now() - start,
                characterId: resolvedCharId,
                mediaId: targetMedia.id,
            });

            return {
                media: {
                    ...targetMedia,
                    character_id: resolvedCharId,
                    characterId: resolvedCharId,
                    role: "sheet",
                    mediaRole: "sheet",
                    is_primary: true,
                    isPrimary: true,
                    step_id: targetMedia.step_id || "upload",
                },
                ok: true,
                url: targetMedia.url,
            };
        } catch (err) {
            const charMediaRepo = this._getCharMediaRepo();
            let mediaConfirmedDeleted = !createdMediaId;

            if (linkCreatedInCall && attachedMediaId && typeof charMediaRepo.unlinkAndReapOrphan === "function") {
                const unlinkRes = await charMediaRepo
                    .unlinkAndReapOrphan(resolvedCharId, attachedMediaId, "sheet")
                    .catch(() => null);
                if (createdMediaId && unlinkRes?.unlinked === true && unlinkRes?.is_orphan === true) {
                    mediaConfirmedDeleted = true;
                }
            }

            if (primaryModified) {
                if (previousPrimaryId && typeof charMediaRepo.setPrimaryMedia === "function") {
                    await charMediaRepo.setPrimaryMedia(resolvedCharId, previousPrimaryId).catch(() => null);
                } else if (typeof charMediaRepo.clearPrimaryMedia === "function") {
                    await charMediaRepo.clearPrimaryMedia(resolvedCharId).catch(() => null);
                }
                if (this.db.characters?.updateCharacterFields) {
                    await this.db.characters
                        .updateCharacterFields(resolvedCharId, { primary_media_id: previousPrimaryId || null })
                        .catch(() => null);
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
                await this._discardStorageKeys([uploadedStorageKey], { traceId, characterId: resolvedCharId });
            }

            crudOperationLog({
                traceId,
                operation: "uploadSheetMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Attach a detail reference image to a character (`character_media.role = "detail"`).
     * Enforces CHARACTER_MAX_DETAIL_MEDIA = 5 fail-fast before upload and atomically inside `attach_character_media`.
     * Never writes to `characters.primary_media_id`.
     */
    async uploadDetailMedia({ characterId, mediaId, imageUrl, file, projectId, userId }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "uploadDetailMedia", characterId });

        let uploadedStorageKey = null;
        let createdMediaId = null;
        let linkCreatedInCall = false;
        let resolvedCharId = characterId;

        try {
            if (!characterId) {
                throw new CrudServiceError("characterId is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "uploadDetailMedia",
                });
            }
            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "uploadDetailMedia",
                });
            }

            const charRecord = await this._assertOwnedCharacter({
                characterId,
                userId,
                projectId,
                traceId,
                operation: "uploadDetailMedia",
            });
            if (!mediaId && !imageUrl && !file) {
                throw new CrudServiceError("Either file, mediaId, or imageUrl is required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "uploadDetailMedia",
                });
            }
            resolvedCharId = charRecord.id || characterId;
            const effectiveProjectId = projectId || charRecord.project_id || null;
            const charMediaRepo = this._getCharMediaRepo();

            // Fail-fast quota remaining check before consuming storage
            const links = await (charMediaRepo.findByCharacter?.(resolvedCharId) || []);
            const currentDetailCount = Array.isArray(links)
                ? links.filter((l) => (l.role || l.mediaRole) === "detail").length
                : 0;
            const remaining = CHARACTER_MAX_DETAIL_MEDIA - currentDetailCount;
            if (remaining <= 0) {
                throw new CrudServiceError("Maximum 5 detail images allowed per character", {
                    statusCode: 400,
                    errorCode: "LIMIT_EXCEEDED",
                    traceId,
                    operation: "uploadDetailMedia",
                });
            }

            let targetMedia = null;
            if (file || imageUrl) {
                const uploadSource = file || imageUrl;
                const uploadRes = await this.mediaUploadService.upload({
                    files: [uploadSource],
                    policy: CHARACTER_DETAIL_UPLOAD_POLICY,
                    maxFiles: remaining,
                    userId,
                });
                const uploadedFile = (uploadRes?.uploaded || uploadRes?.files || [])[0];
                if (!uploadedFile?.url) {
                    throw new CrudServiceError("Upload failed to produce any file", {
                        statusCode: 500,
                        errorCode: "UPLOAD_FAILED",
                        traceId,
                        operation: "uploadDetailMedia",
                    });
                }
                uploadedStorageKey = uploadedFile.storageKey || null;

                targetMedia = await this.db.media.createMedia(
                    buildUploadedMediaPayload(uploadedFile, effectiveProjectId)
                );
                createdMediaId = targetMedia?.id || null;
            } else {
                targetMedia = await this._resolveOwnedSourceMedia({
                    mediaId,
                    userId,
                    projectId: effectiveProjectId,
                    traceId,
                    operation: "uploadDetailMedia",
                });
            }

            let attachRes;
            try {
                attachRes = await charMediaRepo.attachMedia({
                    characterId: resolvedCharId,
                    mediaId: targetMedia.id,
                    role: "detail",
                    maxAllowed: CHARACTER_MAX_DETAIL_MEDIA,
                    autoPrimary: false,
                });
            } catch (attachErr) {
                if (isCharacterMediaQuotaError(attachErr)) {
                    throw new CrudServiceError("Maximum 5 detail images allowed per character", {
                        statusCode: 400,
                        errorCode: "LIMIT_EXCEEDED",
                        traceId,
                        operation: "uploadDetailMedia",
                    });
                }
                throw attachErr;
            }
            linkCreatedInCall = attachRes?.is_existing !== true;

            crudOperationLog({
                traceId,
                operation: "uploadDetailMedia",
                status: "ok",
                durationMs: Date.now() - start,
                characterId: resolvedCharId,
                newMediaId: targetMedia.id,
            });

            return {
                media: {
                    ...targetMedia,
                    character_id: resolvedCharId,
                    characterId: resolvedCharId,
                    role: "detail",
                    mediaRole: "detail",
                    is_primary: Boolean(attachRes?.is_primary === true),
                    isPrimary: Boolean(attachRes?.is_primary === true),
                    step_id: targetMedia.step_id || "upload",
                },
                ok: true,
                url: targetMedia.url,
            };
        } catch (err) {
            const charMediaRepo = this._getCharMediaRepo();
            let mediaConfirmedDeleted = !createdMediaId;

            if (linkCreatedInCall && createdMediaId && typeof charMediaRepo.unlinkAndReapOrphan === "function") {
                const unlinkRes = await charMediaRepo
                    .unlinkAndReapOrphan(resolvedCharId, createdMediaId, "detail")
                    .catch(() => null);
                if (unlinkRes?.unlinked === true && unlinkRes?.is_orphan === true) {
                    mediaConfirmedDeleted = true;
                }
            }

            if (createdMediaId && !mediaConfirmedDeleted && typeof this.db.media?.deleteById === "function") {
                const deletedOk = await this.db.media
                    .deleteById(createdMediaId)
                    .then(() => true)
                    .catch(() => false);
                if (deletedOk === true) {
                    mediaConfirmedDeleted = true;
                }
            }

            if (uploadedStorageKey && mediaConfirmedDeleted === true) {
                await this._discardStorageKeys([uploadedStorageKey], { traceId, characterId: resolvedCharId });
            }

            crudOperationLog({
                traceId,
                operation: "uploadDetailMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Remove a detail reference image from character using 3-table safe orphan reaping.
     */
    async removeDetailMedia({ characterId, mediaId, userId }) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "removeDetailMedia", characterId, mediaId });

        try {
            if (!characterId || !mediaId) {
                throw new CrudServiceError("characterId and mediaId are required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "removeDetailMedia",
                });
            }
            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "removeDetailMedia",
                });
            }

            const charRecord = await this._assertOwnedCharacter({
                characterId,
                userId,
                traceId,
                operation: "removeDetailMedia",
            });
            const resolvedCharId = charRecord.id || characterId;
            const charMediaRepo = this._getCharMediaRepo();

            const mediaRec = await this.db.media?.findById?.(mediaId, "id, url, step_id").catch(() => null);
            const charLinks = charMediaRepo.findByMedia
                ? await charMediaRepo.findByMedia(mediaId).catch(() => [])
                : [];
            const charLink = charLinks.find((r) => (r.character_id || r.characterId) === resolvedCharId);
            const mediaRole = charLink?.role || mediaRec?.mediaRole || mediaRec?.role;
            if (mediaRole && mediaRole !== "detail") {
                throw new CrudServiceError("Cannot delete non-detail media with removeDetailMedia", {
                    statusCode: 400,
                    errorCode: "INVALID_OPERATION",
                    traceId,
                    operation: "removeDetailMedia",
                });
            }

            // Atomic 3-table cross-junction unlink and orphan reaping protocol
            const reapResult = await charMediaRepo.unlinkAndReapOrphan(resolvedCharId, mediaId, "detail");
            if (reapResult?.unlinked === true && reapResult.is_orphan === true && reapResult.storage_url) {
                if (this.storageService?.deleteByUrl) {
                    await this.storageService.deleteByUrl(reapResult.storage_url).catch((err) => {
                        crudOperationLog({
                            traceId,
                            operation: "removeDetailMedia:storageDelete",
                            status: "warning",
                            characterId: resolvedCharId,
                            mediaId,
                            message: err.message,
                        });
                    });
                }
            }

            crudOperationLog({
                traceId,
                operation: "removeDetailMedia",
                status: "ok",
                durationMs: Date.now() - start,
                characterId: resolvedCharId,
                mediaId,
            });

            return { ok: true };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "removeDetailMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }
}

export default CharacterMediaService;
