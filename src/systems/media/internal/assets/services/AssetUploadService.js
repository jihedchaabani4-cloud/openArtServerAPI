/**
 * AssetUploadService
 * @owns Standalone asset upload orchestration, folder assignment, and UPLOAD asset container creation.
 * Dedicated application service owning standalone asset upload orchestration.
 *
 * Owns:
 * - Standalone asset project and folder authorization & usability
 * - Resolution of existing media assets via AssetMediaService
 * - Delegation of raw binary ingestion to MediaUploadService.upload()
 * - Auto-creation of UPLOAD asset containers
 * - Attachment of media and assets via AssetMediaService.attachMediaItems()
 * - Rollback of empty UPLOAD asset container on attach failure
 *
 * Public methods:
 * - uploadAsset(options)
 */

import { randomUUID } from "node:crypto";
import {
    SourceResolver,
    DEFAULT_UPLOAD_POLICY,
    extractOptionalMediaMetadata,
} from "../../media/tools.js";
import { crudOperationLog, CrudServiceError, calculateAspectRatio } from "#shared";
import { MediaValidationError } from "../../errors.js";

export class AssetUploadService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db                          - Repositories (db.media, db.assets, db.projects, db.folders, db.assetMedia)
     * @param {Object} deps.mediaUploadService          - MediaUploadService instance
     * @param {Object} deps.assetMediaService           - AssetMediaService instance
     * @param {Object} deps.authService                 - AssetAuthorizationService instance
     * @param {Object} [deps.mediaService]              - Canonical MediaService instance
     * @param {Object} [deps.folderService]             - FolderService instance
     */
    constructor({
        db,
        mediaUploadService,
        assetMediaService,
        authService,
        mediaService = null,
        folderService = null,
        resolveProjectId = null,
    } = {}) {
        if (!mediaUploadService || typeof mediaUploadService.upload !== "function") {
            throw new MediaValidationError("AssetUploadService requires mediaUploadService with an upload method.");
        }
        if (!assetMediaService || typeof assetMediaService.attachMediaItems !== "function") {
            throw new MediaValidationError("AssetUploadService requires assetMediaService with an attachMediaItems method.");
        }
        if (!authService || typeof authService.verifyAssetOwnership !== "function") {
            throw new MediaValidationError("AssetUploadService requires authService with a verifyAssetOwnership method.");
        }
        this.db = db;
        this.mediaUploadService = mediaUploadService;
        this.assetMediaService = assetMediaService;
        this.authService = authService;
        this.mediaService = mediaService;
        this.folderService = folderService;
        this.resolveProjectId = typeof resolveProjectId === "function" ? resolveProjectId : null;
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

    /**
     * Orchestrates standalone asset upload, asset container creation, and media row persistence.
     */
    async uploadAsset(options) {
        const {
            source,
            userId,
            projectId = null,
            assetId: explicitAssetId = null,
            asset_id: explicitAssetIdSnake = null,
            workflowId: explicitWorkflowId = null,
            workflow_id: explicitWorkflowIdSnake = null,
            stepId = null,
            displayName = null,
            req = null,
        } = options;
        const requestedAssetId = explicitAssetId || explicitAssetIdSnake || explicitWorkflowId || explicitWorkflowIdSnake || null;

        const traceId = randomUUID();
        const start = Date.now();

        crudOperationLog({ traceId, operation: "assetUpload:start", userId, purpose: "default" });

        try {
            if (!userId) {
                throw new CrudServiceError("User ID is required for asset upload.", {
                    statusCode: 401,
                    errorCode: "UNAUTHORIZED",
                    traceId,
                    operation: "assetUpload",
                });
            }

            // Project ownership verification & optional "default" resolution
            let resolvedExplicitProjectId = projectId;
            if (resolvedExplicitProjectId === "default" && this.resolveProjectId) {
                resolvedExplicitProjectId = await this.resolveProjectId({ userId, projectId: "default" });
            }

            if (resolvedExplicitProjectId) {
                if (this.db?.projects?.findByUser) {
                    const projects = await this.db.projects.findByUser(userId, resolvedExplicitProjectId);
                    if (!projects || projects.length === 0) {
                        throw new CrudServiceError(`Project ${resolvedExplicitProjectId} not found`, {
                            statusCode: 404,
                            errorCode: "NOT_FOUND",
                            traceId,
                            operation: "assetUpload",
                        });
                    }
                } else if (this.db?.projects?.findById) {
                    const record = await this.db.projects.findById(resolvedExplicitProjectId);
                    if (!record || record.user_id !== userId) {
                        throw new CrudServiceError(`Project ${resolvedExplicitProjectId} not found`, {
                            statusCode: 404,
                            errorCode: "NOT_FOUND",
                            traceId,
                            operation: "assetUpload",
                        });
                    }
                }
            }

            // Folder validation & usability verification
            const rawFolderId = options.folderId ?? options.folder_id ?? options.collectionId ?? options.collection_id ?? null;
            let validatedFolderId = null;

            if (rawFolderId && !["none", "null", "undefined"].includes(String(rawFolderId).trim().toLowerCase())) {
                if (!resolvedExplicitProjectId) {
                    throw new CrudServiceError("project_id is required when folderId is specified", {
                        statusCode: 400,
                        errorCode: "VALIDATION_ERROR",
                        traceId,
                        operation: "assetUpload",
                    });
                }
                if (this.folderService) {
                    try {
                        validatedFolderId = await this.folderService.validateAndAssertUsable(rawFolderId, userId, resolvedExplicitProjectId);
                    } catch (folderErr) {
                        throw new CrudServiceError(folderErr.message, {
                            statusCode: folderErr.statusCode || (folderErr.status === 404 ? 404 : 400),
                            errorCode: folderErr.errorCode || (folderErr.statusCode === 404 ? "NOT_FOUND" : "VALIDATION_ERROR"),
                            traceId,
                            operation: "assetUpload",
                        });
                    }
                } else {
                    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
                    if (typeof rawFolderId !== "string" || !rawFolderId.trim() || !UUID_REGEX.test(rawFolderId.trim())) {
                        throw new CrudServiceError("folderId must be a valid UUID or null", {
                            statusCode: 400,
                            errorCode: "VALIDATION_ERROR",
                            traceId,
                            operation: "assetUpload",
                        });
                    }
                    if (this.db?.folders?.findOwnedInProject) {
                        const folderRecord = await this.db.folders.findOwnedInProject(rawFolderId.trim(), resolvedExplicitProjectId, userId);
                        if (!folderRecord) {
                            throw new CrudServiceError(`Folder ${rawFolderId} not found in project ${resolvedExplicitProjectId}`, {
                                statusCode: 404,
                                errorCode: "NOT_FOUND",
                                traceId,
                                operation: "assetUpload",
                            });
                        }
                    }
                    validatedFolderId = rawFolderId.trim();
                }
            }

            const descriptor = SourceResolver.resolve(source);

            // ── Case 1: Existing Media ID (UUID) or Asset UUID ───────────────────
            if (descriptor.kind === "media_id") {
                const sourceId = descriptor.value;
                let existingMedia = null;

                try {
                    existingMedia = await this.assetMediaService.resolveOwnedSourceMedia({
                        mediaId: sourceId,
                        userId,
                        projectId,
                        req,
                    });
                } catch (resolveErr) {
                    if (options.imageUrl || descriptor.fallbackUrl) {
                        const fallbackSource = options.imageUrl || descriptor.fallbackUrl;
                        return this.uploadAsset({ ...options, source: fallbackSource });
                    }
                    throw resolveErr;
                }

                if (requestedAssetId && this.assetMediaService?.attachMediaItems) {
                    const isAssetAuthorized = await this.authService.verifyAssetOwnership(requestedAssetId, userId, req);
                    if (!isAssetAuthorized) {
                        throw new CrudServiceError("Asset not found.", {
                            statusCode: 404,
                            errorCode: "NOT_FOUND",
                            traceId,
                            operation: "assetUpload",
                        });
                    }
                    await this.assetMediaService.attachMediaItems({
                        assetId: requestedAssetId,
                        projectId,
                        userId,
                        role: "output",
                        maxAllowed: null,
                        autoPrimary: false,
                        items: [{ kind: "existing", mediaId: existingMedia.id }],
                        req,
                    });
                }

                crudOperationLog({
                    traceId,
                    operation: "assetUpload:existing",
                    status: "ok",
                    durationMs: Date.now() - start,
                    mediaId: existingMedia.id,
                });

                const existingType =
                    existingMedia.media_type ||
                    (typeof existingMedia.mime_type === "string" && existingMedia.mime_type.toLowerCase().startsWith("audio/")
                        ? "audio"
                        : null) ||
                    (existingMedia.url?.match(/\.(mp3|wav|m4a|ogg|flac|aac|opus|weba)(\?|$)/i) ? "audio" : null) ||
                    (existingMedia.url?.match(/\.(mp4|webm|mov)(\?|$)/i) ? "video" : "image");
                const isExistingAudio = existingType === "audio";
                const existingWidth = isExistingAudio ? (existingMedia.width ?? null) : (existingMedia.width || 1024);
                const existingHeight = isExistingAudio ? (existingMedia.height ?? null) : (existingMedia.height || 1024);
                const existingOptionalMeta = extractOptionalMediaMetadata(existingMedia);

                return {
                    media: existingMedia,
                    isNew: false,
                    mediaId: existingMedia.id,
                    assetId: requestedAssetId || null,
                    parent_asset_id: requestedAssetId || null,
                    parentAssetId: requestedAssetId || null,
                    asset_id: existingMedia.id,
                    workflowId: requestedAssetId || null,
                    workflow_id: requestedAssetId || null,
                    url: existingMedia.url,
                    type: existingType,
                    width: existingWidth,
                    height: existingHeight,
                    ratio: isExistingAudio ? null : calculateAspectRatio(existingWidth, existingHeight),
                    ...existingOptionalMeta,
                };
            }

            // ── Case 2: New Ingestion via pure binary pipeline ───────────────────
            let targetProjectId = resolvedExplicitProjectId || null;

            if (!targetProjectId && !requestedAssetId) {
                if (this.resolveProjectId) {
                    targetProjectId = await this.resolveProjectId({
                        userId,
                        projectId: null,
                        folderId: validatedFolderId,
                    });
                } else {
                    const latestProject = await this.db.projects.findMostRecentForUser(userId);
                    if (!latestProject?.id) {
                        throw new CrudServiceError(
                            "project_id is required: the user has no project available for this upload.",
                            {
                                statusCode: 400,
                                errorCode: "VALIDATION_ERROR",
                                traceId,
                                operation: "assetUpload",
                            }
                        );
                    }
                    targetProjectId = latestProject.id;
                }
            }

            const uploadResult = await this.mediaUploadService.upload({
                files: [source],
                policy: DEFAULT_UPLOAD_POLICY,
                maxFiles: 1,
                userId,
            });
            const uploadItem = uploadResult.uploaded[0];

            const assetRepo = this._assetRepo();
            let targetAssetId = requestedAssetId;
            let containerAsset = null;

            try {
                if (targetAssetId) {
                    const isAssetAuthorized = await this.authService.verifyAssetOwnership(targetAssetId, userId, req);
                    if (!isAssetAuthorized) {
                        throw new CrudServiceError("Asset not found.", {
                            statusCode: 404,
                            errorCode: "NOT_FOUND",
                            traceId,
                            operation: "assetUpload",
                        });
                    }
                    if (!targetProjectId) {
                        const existingAsset = await assetRepo.findById(targetAssetId, "project_id");
                        if (!existingAsset?.project_id) {
                            throw new CrudServiceError("Asset not found.", {
                                statusCode: 404,
                                errorCode: "NOT_FOUND",
                                traceId,
                                operation: "assetUpload",
                            });
                        }
                        targetProjectId = existingAsset.project_id;
                    }
                } else {
                    containerAsset = await assetRepo.createAsset({
                        project_id: targetProjectId,
                        display_name: displayName || uploadItem.originalName || "Ingested Asset",
                        source_type: "upload",
                        folder_id: validatedFolderId,
                        user_id: userId,
                    });
                    targetAssetId = containerAsset.id;
                }
            } catch (containerErr) {
                if (uploadItem.storageKey && this.mediaUploadService?.discard) {
                    await this.mediaUploadService.discard([uploadItem.storageKey]).catch(() => null);
                }
                throw containerErr;
            }

            const effectiveStepId = (stepId && !["character_detail", "character_sheet", "character_reference", "element_sheet", "element_reference"].includes(stepId))
                ? stepId
                : "upload";

            const effectiveRole = containerAsset ? "original" : "output";

            const isAudioUpload =
                (uploadItem.type || uploadItem.mediaType || uploadItem.media_type) === "audio" ||
                (typeof uploadItem.mimeType === "string" && uploadItem.mimeType.toLowerCase().startsWith("audio/"));
            const extractedMeta = extractOptionalMediaMetadata(uploadItem);
            if (isAudioUpload && extractedMeta.media_type === undefined) {
                extractedMeta.media_type = "audio";
            }

            const normalizedUploadItem = {
                ...uploadItem,
                width: isAudioUpload ? null : uploadItem.width,
                height: isAudioUpload ? null : uploadItem.height,
                ratio: isAudioUpload ? null : uploadItem.ratio,
                ...extractedMeta,
            };

            try {
                const attachResult = await this.assetMediaService.attachMediaItems({
                    assetId: targetAssetId,
                    projectId: targetProjectId,
                    userId,
                    role: effectiveRole,
                    maxAllowed: null,
                    autoPrimary: Boolean(containerAsset),
                    items: [
                        {
                            kind: "uploaded",
                            uploadedFile: normalizedUploadItem,
                            stepId: effectiveStepId,
                        },
                    ],
                    req,
                });
                let mediaRecord = attachResult.attached[0].media;

                const metadataPatch = {};
                for (const [key, value] of Object.entries(extractedMeta)) {
                    if (value !== undefined && mediaRecord?.[key] === undefined) {
                        metadataPatch[key] = value;
                    }
                }
                if (isAudioUpload) {
                    if (mediaRecord?.width !== null) metadataPatch.width = null;
                    if (mediaRecord?.height !== null) metadataPatch.height = null;
                }

                if (Object.keys(metadataPatch).length > 0 && mediaRecord?.id) {
                    const repo = this.mediaService?.mediaRepo || this.db?.media;
                    const updateFn =
                        typeof repo?.updateFields === "function"
                            ? (id, fields) => repo.updateFields(id, fields)
                            : typeof repo?.updateMedia === "function"
                                ? (id, fields) => repo.updateMedia(id, fields)
                                : null;
                    if (updateFn) {
                        const updatedRecord = await updateFn(mediaRecord.id, metadataPatch).catch(() => null);
                        if (updatedRecord) {
                            mediaRecord = updatedRecord;
                        }
                    }
                }

                crudOperationLog({
                    traceId,
                    operation: "assetUpload:success",
                    status: "ok",
                    durationMs: Date.now() - start,
                    mediaId: mediaRecord.id,
                    url: uploadItem.url,
                });

                return {
                    media: mediaRecord,
                    isNew: true,
                    mediaId: mediaRecord.id,
                    assetId: targetAssetId,
                    parent_asset_id: targetAssetId,
                    parentAssetId: targetAssetId,
                    asset_id: mediaRecord.id,
                    workflowId: targetAssetId,
                    workflow_id: targetAssetId,
                    source_type: "upload",
                    folderId: validatedFolderId,
                    folder_id: validatedFolderId,
                    url: uploadItem.url,
                    type: uploadItem.type,
                    width: isAudioUpload ? null : uploadItem.width,
                    height: isAudioUpload ? null : uploadItem.height,
                    ratio: isAudioUpload ? null : uploadItem.ratio,
                    format: uploadItem.format,
                    sizeBytes: uploadItem.size || uploadItem.sizeBytes,
                    inspection: uploadItem.inspection,
                    ...extractedMeta,
                };
            } catch (attachErr) {
                if (containerAsset) {
                    const rollbackResult = attachErr?.rollbackResult;
                    if (rollbackResult?.complete === true) {
                        try {
                            if (assetRepo?.deleteById) {
                                await assetRepo.deleteById(containerAsset.id);
                            }
                        } catch (deleteAssetErr) {
                            crudOperationLog({
                                traceId,
                                operation: "assetUpload:containerCleanup",
                                status: "warning",
                                message: deleteAssetErr?.message,
                            });
                        }
                    } else {
                        crudOperationLog({
                            traceId,
                            operation: "assetUpload:containerAssetPreserved",
                            status: "error",
                            assetId: containerAsset.id,
                            skippedStorageKeys: rollbackResult?.skippedStorageKeys || [],
                            message: "Container asset preserved because rollback was incomplete (media row or link remains)",
                        });
                    }
                }

                throw attachErr;
            }
        } catch (err) {
            crudOperationLog({
                traceId,
                operation: "assetUpload:error",
                status: "error",
                durationMs: Date.now() - start,
                errorCode: err.statusCode || 500,
                message: err.message,
            });
            throw err;
        }
    }
}

export default AssetUploadService;
