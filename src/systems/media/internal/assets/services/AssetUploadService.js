/**
 * AssetUploadService
 * @owns Standalone asset upload orchestration, folder assignment, and UPLOAD workflow container creation.
 * Dedicated application service owning standalone asset upload orchestration.
 *
 * Owns:
 * - Standalone asset project and folder authorization & usability
 * - Resolution of existing media assets via WorkflowMediaService
 * - Delegation of raw binary ingestion to MediaUploadService.upload()
 * - Auto-creation of UPLOAD workflow containers
 * - Attachment of media and workflows via WorkflowMediaService.attachMediaItems()
 * - Rollback of empty UPLOAD workflow container on attach failure
 *
 * Public methods:
 * - uploadAsset(options)
 */

import { randomUUID } from "node:crypto";
import { SourceResolver } from "../../core/ingestion/SourceResolver.js";
import { DEFAULT_UPLOAD_POLICY } from "../../core/ingestion/UploadPolicy.js";
import { MediaUploadService } from "../../core/services/MediaUploadService.js";
import { extractOptionalMediaMetadata } from "../../core/services/MediaLifecycleService.js";
import { crudOperationLog, CrudServiceError, calculateAspectRatio } from "#shared";
import { MediaValidationError } from "../../errors.js";

export class AssetUploadService {
    /**
     * @param {Object} deps
     * @param {Object} deps.db                          - Repositories (db.media, db.workflows, db.projects, db.folders, db.workflowMedia)
     * @param {Object} deps.mediaUploadService         - MediaUploadService instance (Ticket 01)
     * @param {Object} deps.workflowMediaService       - WorkflowMediaService instance (Ticket 03)
     * @param {Object} [deps.authService]              - WorkflowAuthorizationService instance
     * @param {Object} [deps.mediaService]             - Canonical MediaService instance
     * @param {Object} [deps.folderService]            - FolderService instance
     */
    constructor({
        db,
        mediaUploadService,
        workflowMediaService,
        authService,
        mediaService = null,
        folderService = null,
    } = {}) {
        if (!mediaUploadService || typeof mediaUploadService.upload !== "function") {
            throw new MediaValidationError("AssetUploadService requires mediaUploadService with an upload method.");
        }
        if (!workflowMediaService || typeof workflowMediaService.attachMediaItems !== "function") {
            throw new MediaValidationError("AssetUploadService requires workflowMediaService with an attachMediaItems method.");
        }
        if (!authService || typeof authService.verifyWorkflowOwnership !== "function") {
            throw new MediaValidationError("AssetUploadService requires authService with a verifyWorkflowOwnership method.");
        }
        this.db = db;
        this.mediaUploadService = mediaUploadService;
        this.workflowMediaService = workflowMediaService;
        this.authService = authService;
        this.mediaService = mediaService;
        this.folderService = folderService;
    }

    /**
     * Orchestrates standalone asset upload, workflow container creation, and media row persistence.
     *
     * @param {Object} options
     * @param {any} options.source              - Multipart file, URL, Base64, or existing media_id
     * @param {string} options.userId           - Authenticated User ID
     * @param {string} [options.projectId]      - Target project ID
     * @param {string} [options.sessionId]      - Target session ID
     * @param {string} [options.workflowId]     - Target workflow ID to attach to
     * @param {string} [options.purpose]        - Deprecated preset; DEFAULT_UPLOAD_POLICY is enforced unconditionally
     * @param {string} [options.folder]         - Deprecated folder override; policy.storageFolder is enforced
     * @param {string} [options.displayName]    - Custom name for the asset
     * @param {string} [options.folderId]       - Folder/collection ID
     * @param {Object} [options.req]            - Express request context for bypass checks
     * @returns {Promise<Object>}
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
            folder = null,
            displayName = null,
            req = null,
            imageUrl = null,
        } = options;
        const workflowId = explicitAssetId || explicitAssetIdSnake || explicitWorkflowId || explicitWorkflowIdSnake || null;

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

            // Project ownership verification
            if (projectId) {
                if (this.db?.projects?.findByUser) {
                    const projects = await this.db.projects.findByUser(userId, projectId);
                    if (!projects || projects.length === 0) {
                        throw new CrudServiceError(`Project ${projectId} not found`, {
                            statusCode: 404,
                            errorCode: "NOT_FOUND",
                            traceId,
                            operation: "assetUpload",
                        });
                    }
                } else if (this.db?.projects?.findById) {
                    const record = await this.db.projects.findById(projectId);
                    if (!record || record.user_id !== userId) {
                        throw new CrudServiceError(`Project ${projectId} not found`, {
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
                if (!projectId) {
                    throw new CrudServiceError("project_id is required when folderId is specified", {
                        statusCode: 400,
                        errorCode: "VALIDATION_ERROR",
                        traceId,
                        operation: "assetUpload",
                    });
                }
                if (this.folderService) {
                    try {
                        validatedFolderId = await this.folderService.validateAndAssertUsable(rawFolderId, userId, projectId);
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
                        const folderRecord = await this.db.folders.findOwnedInProject(rawFolderId.trim(), projectId, userId);
                        if (!folderRecord) {
                            throw new CrudServiceError(`Folder ${rawFolderId} not found in project ${projectId}`, {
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

            // ── Case 1: Existing Media ID (UUID) or Workflow UUID ─────────────────
            if (descriptor.kind === "media_id") {
                const assetId = descriptor.value;
                let existingMedia = null;

                try {
                    existingMedia = await this.workflowMediaService.resolveOwnedSourceMedia({
                        mediaId: assetId,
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

                // If a target workflowId is provided, verify ownership and attach existing media
                if (workflowId && this.workflowMediaService?.attachMediaItems) {
                    const isWfAuthorized = await this.authService.verifyWorkflowOwnership(workflowId, userId, req);
                    if (!isWfAuthorized) {
                        throw new CrudServiceError("Workflow not found.", {
                            statusCode: 404,
                            errorCode: "NOT_FOUND",
                            traceId,
                            operation: "assetUpload",
                        });
                    }
                    await this.workflowMediaService.attachMediaItems({
                        workflowId,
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
                    assetId: workflowId || null,
                    parent_asset_id: workflowId || null,
                    parentAssetId: workflowId || null,
                    asset_id: existingMedia.id,
                    workflowId: workflowId || null,
                    workflow_id: workflowId || null,
                    url: existingMedia.url,
                    type: existingType,
                    width: existingWidth,
                    height: existingHeight,
                    ratio: isExistingAudio ? null : calculateAspectRatio(existingWidth, existingHeight),
                    ...existingOptionalMeta,
                };
            }

            // ── Case 2: New Ingestion via pure binary pipeline ───────────────────
            let targetProjectId = projectId || null;

            if (!targetProjectId && !workflowId) {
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

            // Perform binary upload via MediaUploadService
            const uploadResult = await this.mediaUploadService.upload({
                files: [source],
                policy: DEFAULT_UPLOAD_POLICY,
                maxFiles: 1,
                userId,
            });
            const uploadItem = uploadResult.uploaded[0];

            // Ensure Workflow container exists
            let targetWorkflowId = workflowId;
            let containerWf = null;

            try {
                if (targetWorkflowId) {
                    const isWfAuthorized = await this.authService.verifyWorkflowOwnership(targetWorkflowId, userId, req);
                    if (!isWfAuthorized) {
                        throw new CrudServiceError("Workflow not found.", {
                            statusCode: 404,
                            errorCode: "NOT_FOUND",
                            traceId,
                            operation: "assetUpload",
                        });
                    }
                    if (!targetProjectId) {
                        const existingWf = await this.db.workflows.findById(targetWorkflowId, "project_id");
                        if (!existingWf?.project_id) {
                            throw new CrudServiceError("Workflow not found.", {
                                statusCode: 404,
                                errorCode: "NOT_FOUND",
                                traceId,
                                operation: "assetUpload",
                            });
                        }
                        targetProjectId = existingWf.project_id;
                    }
                } else {
                    // Auto-create an upload asset container so asset_media relation is linked
                    const assetsRepo = this.db?.assets || this.db?.workflows;
                    const createContainerFn =
                        typeof assetsRepo?.createAsset === "function"
                            ? assetsRepo.createAsset.bind(assetsRepo)
                            : assetsRepo.createWorkflow.bind(assetsRepo);
                    containerWf = await createContainerFn({
                        project_id: targetProjectId,
                        display_name: displayName || uploadItem.originalName || "Ingested Asset",
                        source_type: "upload",
                        folder_id: validatedFolderId,
                        user_id: userId,
                    });
                    targetWorkflowId = containerWf.id;
                }
            } catch (containerErr) {
                // If workflow verification or container creation failed, discard the uploaded file
                if (uploadItem.storageKey && this.mediaUploadService?.discard) {
                    await this.mediaUploadService.discard([uploadItem.storageKey]).catch(() => null);
                }
                throw containerErr;
            }

            const effectiveStepId = (stepId && !["character_detail", "character_sheet", "character_reference", "element_sheet", "element_reference"].includes(stepId))
                ? stepId
                : "upload";

            const effectiveRole = containerWf ? "original" : "output";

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
                const attachResult = await this.workflowMediaService.attachMediaItems({
                    workflowId: targetWorkflowId,
                    projectId: targetProjectId,
                    userId,
                    role: effectiveRole,
                    maxAllowed: null,
                    autoPrimary: Boolean(containerWf),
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

                // Persist extracted rich metadata (and null dimensions for audio) when not already written by attachMediaItems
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
                    assetId: targetWorkflowId,
                    parent_asset_id: targetWorkflowId,
                    parentAssetId: targetWorkflowId,
                    asset_id: mediaRecord.id,
                    workflowId: targetWorkflowId,
                    workflow_id: targetWorkflowId,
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
                // If containerWf was created in this call, clean it up ONLY when rollback complete === true
                if (containerWf) {
                    const rollbackResult = attachErr?.rollbackResult;
                    if (rollbackResult?.complete === true) {
                        try {
                            if (this.db?.workflows?.deleteById) {
                                await this.db.workflows.deleteById(containerWf.id);
                            }
                        } catch (deleteWfErr) {
                            crudOperationLog({
                                traceId,
                                operation: "assetUpload:containerCleanup",
                                status: "warning",
                                message: deleteWfErr?.message,
                            });
                        }
                    } else {
                        crudOperationLog({
                            traceId,
                            operation: "assetUpload:containerWfPreserved",
                            status: "error",
                            workflowId: containerWf.id,
                            skippedStorageKeys: rollbackResult?.skippedStorageKeys || [],
                            message: "Container workflow preserved because rollback was incomplete (media row or link remains)",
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
