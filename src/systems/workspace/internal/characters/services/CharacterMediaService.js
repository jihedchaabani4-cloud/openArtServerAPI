/**
 * @owns System 4: Media & Storage — Characters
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
import { crudOperationLog, CrudServiceError, ValidationError as SharedValidationError, envConfig } from "#shared";
import {
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
} from "../policies.js";
import { assertWorkspaceOwns as defaultAssertOwns } from "../../ownership.js";
import { hasInFlightMedia } from "../../media/tools.js";
import { MediaConflictError } from "../../errors.js";
import { characterMediaRepository } from "../db/CharacterMediaRepository.js";
import { resolveCharacterSheetMedia, toV1CharacterMediaItem } from "./characterMediaDto.js";
import { CharactersError, isCharacterMediaQuotaError } from "../errors.js";

export const CHARACTER_MAX_DETAIL_MEDIA = envConfig.characterMaxDetailMedia;
const ALLOWED_CHARACTER_MEDIA_ROLES = new Set(["sheet", "detail"]);

function buildUploadedMediaPayload(uploadedFile, projectId, userId = null) {
    return {
        project_id: projectId || null,
        ...(userId ? { user_id: userId } : {}),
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

    async _resolveOwnedSourceMedia({ mediaId, userId, projectId = null, enforceProjectMatch = false, traceId, operation }) {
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

        if (enforceProjectMatch && projectId && sourceMedia.project_id && sourceMedia.project_id !== projectId) {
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
     * Set or upload the 3-view turnaround sheet media for a character.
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
                    buildUploadedMediaPayload(uploadedFile, effectiveProjectId, userId)
                );
                createdMediaId = targetMedia?.id || null;
            } else {
                targetMedia = await this._resolveOwnedSourceMedia({
                    mediaId,
                    userId,
                    projectId: projectId || null,
                    enforceProjectMatch: Boolean(projectId),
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
            });
            linkCreatedInCall = attachRes?.is_existing !== true;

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
                    step_id: targetMedia.step_id || "upload",
                    created_at: attachRes?.created_at || targetMedia.create_time || new Date().toISOString(),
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
                    details: { max: CHARACTER_MAX_DETAIL_MEDIA, current: currentDetailCount },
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
                    buildUploadedMediaPayload(uploadedFile, effectiveProjectId, userId)
                );
                createdMediaId = targetMedia?.id || null;
            } else {
                targetMedia = await this._resolveOwnedSourceMedia({
                    mediaId,
                    userId,
                    projectId: projectId || null,
                    enforceProjectMatch: Boolean(projectId),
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
                    step_id: targetMedia.step_id || "upload",
                    created_at: attachRes?.created_at || targetMedia.create_time || new Date().toISOString(),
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
     * Unified v1 attachment entrypoint supporting owned `mediaId` OR `source`
     * (multipart file, Buffer, `source_url`, or `base64`), enforcing max 5 `detail` media
     * and promoting `role = "sheet"` cleanly when `role === "sheet"`.
     *
     * @param {Object} params
     * @param {string} params.characterId
     * @param {string} params.userId
     * @param {string|null} [params.mediaId=null]
     * @param {any} [params.source=null]
     * @param {"sheet"|"detail"} [params.role="detail"]
     * @param {string|null} [params.projectId=null]
     * @returns {Promise<Object>} Clean v1 Character Media DTO
     */
    async addMedia({
        characterId,
        userId,
        mediaId = null,
        source = null,
        role = "detail",
        projectId = null,
    } = {}) {
        const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "";
        if (!ALLOWED_CHARACTER_MEDIA_ROLES.has(normalizedRole)) {
            const err = new SharedValidationError(
                "invalid_parameter",
                `Invalid role "${role}". Allowed roles: sheet, detail.`,
                { statusCode: 400, context: { param: "role" } }
            );
            err.param = "role";
            throw err;
        }

        const cleanMediaId = typeof mediaId === "string" && mediaId.trim() ? mediaId.trim() : null;
        const hasSource = source !== null && source !== undefined && source !== "";

        if (cleanMediaId && hasSource) {
            const err = new SharedValidationError(
                "invalid_parameter",
                "Provide either media_id or a media source (file/source_url/base64), not both.",
                { statusCode: 400, context: { param: "media_id" } }
            );
            err.param = "media_id";
            throw err;
        }

        if (!cleanMediaId && !hasSource) {
            const err = new SharedValidationError(
                "invalid_parameter",
                "Either media_id, file, source_url, or base64 is required.",
                { statusCode: 400, context: { param: "media_id" } }
            );
            err.param = "media_id";
            throw err;
        }

        const isBinaryFile =
            hasSource &&
            (Buffer.isBuffer(source) || (typeof source === "object" && Buffer.isBuffer(source.buffer)));
        const payload = {
            characterId,
            userId,
            projectId,
            mediaId: cleanMediaId,
            file: isBinaryFile ? source : null,
            imageUrl: hasSource && !isBinaryFile ? source : null,
        };

        const result =
            normalizedRole === "sheet"
                ? await this.uploadSheetMedia(payload)
                : await this.uploadDetailMedia(payload);

        return toV1CharacterMediaItem(result.media);
    }

    /**
     * Unlink media of EITHER `sheet` or `detail` role from a character after verifying ownership
     * and enforcing the `409 media_processing` in-flight guard, then reap orphan media via
     * 3-table safe `unlink_character_media_and_reap_orphan(characterId, mediaId, null)`.
     *
     * @param {Object} params
     * @param {string} params.characterId
     * @param {string} params.mediaId
     * @param {string} params.userId
     * @param {"sheet"|"detail"|null} [params.role=null]
     * @returns {Promise<{ character_id: string, media_id: string, unlinked: true, media_reaped: boolean, sheet_media_id: string|null }>}
     */
    async removeMedia({ characterId, mediaId, userId, role = null } = {}) {
        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "removeMedia", characterId, mediaId });

        try {
            if (!characterId || !mediaId) {
                throw new CrudServiceError("characterId and mediaId are required", {
                    statusCode: 400,
                    errorCode: "VALIDATION_ERROR",
                    traceId,
                    operation: "removeMedia",
                });
            }
            if (!userId || userId === "anonymous") {
                throw new CrudServiceError("Authentication required", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "removeMedia",
                });
            }

            const charRecord = await this._assertOwnedCharacter({
                characterId,
                userId,
                traceId,
                operation: "removeMedia",
            });
            const resolvedCharId = charRecord.id || characterId;
            const charMediaRepo = this._getCharMediaRepo();

            // Check in-flight status BEFORE unlinking (both media row and joined link row)
            const mediaRec = await this.db.media?.findById?.(mediaId).catch(() => null);
            let charLink = null;
            if (typeof charMediaRepo.findByCharacter === "function") {
                const links = (await charMediaRepo.findByCharacter(resolvedCharId).catch(() => [])) || [];
                charLink = links.find((r) => (r.media_id || r.mediaId || r.id) === mediaId) || null;
            }
            if (!charLink && typeof charMediaRepo.findByMedia === "function") {
                const charLinks = (await charMediaRepo.findByMedia(mediaId).catch(() => [])) || [];
                charLink = charLinks.find((r) => (r.character_id || r.characterId) === resolvedCharId) || null;
            }

            if (hasInFlightMedia([mediaRec, charLink].filter(Boolean))) {
                throw new MediaConflictError("Cannot unlink media while it is still processing", {
                    code: "media_processing",
                    errorCode: "MEDIA_PROCESSING",
                    statusCode: 409,
                    context: { characterId: resolvedCharId, mediaId },
                });
            }

            if (role) {
                const mediaRole = charLink?.role || mediaRec?.mediaRole || mediaRec?.role;
                if (mediaRole && mediaRole !== role) {
                    throw new CrudServiceError(`Cannot delete non-${role} media with removeDetailMedia`, {
                        statusCode: 400,
                        errorCode: "INVALID_OPERATION",
                        traceId,
                        operation: "removeMedia",
                    });
                }
            }

            // Atomic 3-table cross-junction unlink and orphan reaping protocol (role = null -> supports BOTH sheet and detail)
            const reapResult = await charMediaRepo.unlinkAndReapOrphan(resolvedCharId, mediaId, role);
            if (reapResult?.unlinked !== true) {
                throw new CrudServiceError("Media is not linked to this character", {
                    statusCode: 404,
                    errorCode: "NOT_FOUND",
                    traceId,
                    operation: "removeMedia",
                });
            }

            const mediaReaped = Boolean(reapResult.is_orphan === true);
            if (mediaReaped && reapResult.storage_url) {
                if (this.storageService?.deleteByUrl) {
                    await this.storageService.deleteByUrl(reapResult.storage_url).catch((err) => {
                        crudOperationLog({
                            traceId,
                            operation: "removeMedia:storageDelete",
                            status: "warning",
                            characterId: resolvedCharId,
                            mediaId,
                            message: err.message,
                        });
                    });
                }
            }

            // Resolve current active sheet_media_id after unlinking
            let sheetMediaId = null;
            if (typeof charMediaRepo.getLatestSheetMedia === "function") {
                const latestSheet = await charMediaRepo.getLatestSheetMedia(resolvedCharId).catch(() => null);
                sheetMediaId = latestSheet?.media_id || latestSheet?.id || null;
            } else if (typeof charMediaRepo.findByCharacter === "function") {
                const remaining = (await charMediaRepo.findByCharacter(resolvedCharId).catch(() => [])) || [];
                sheetMediaId = resolveCharacterSheetMedia(remaining).sheetMediaId;
            }

            crudOperationLog({
                traceId,
                operation: "removeMedia",
                status: "ok",
                durationMs: Date.now() - start,
                characterId: resolvedCharId,
                mediaId,
                mediaReaped,
                sheetMediaId,
            });

            return {
                character_id: resolvedCharId,
                media_id: mediaId,
                unlinked: true,
                media_reaped: mediaReaped,
                sheet_media_id: sheetMediaId,
            };
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "removeMedia",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.errorCode || err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }

    /**
     * Backwards-compatible delegation wrapper for `removeMedia` restricted to `detail` role
     * (preserves legacy tools tests while v1 `removeMedia` unlinks BOTH `sheet` and `detail` roles).
     */
    async removeDetailMedia({ characterId, mediaId, userId }) {
        const result = await this.removeMedia({ characterId, mediaId, userId, role: "detail" });
        return { ok: true, ...result };
    }
}

export default CharacterMediaService;
