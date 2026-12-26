/**
 * Media Peer Module — Single Internal Black-Box Entrypoint
 *
 * Pure, entity-agnostic media tools, services, policies, storage helpers,
 * and repository primitives for `public.media`.
 *
 * Peer modules and public gateways MUST import from this module rather than
 * reaching into `internal/media/**` subpaths.
 */

import { createLogger, envConfig, calculateAspectRatio } from "#shared";
import {
    MediaValidationError,
    MediaConflictError,
    MediaStorageError,
} from "../errors.js";
import { MediaRepository } from "./db/MediaRepository.js";
import { MediaService, toV1MediaDto } from "./services/MediaService.js";
import { MediaUploadService } from "./services/MediaUploadService.js";
import {
    MediaWorkflowLifecycleService,
    MEDIA_WORKFLOW_STATUS,
    MEDIA_IN_FLIGHT_STATUSES,
    isMediaInFlight,
    isMediaFailed,
    hasInFlightMedia,
    areAllWorkflowMediaFailed,
    extractOptionalMediaMetadata,
    failWorkflowPendingMedia,
    getMediaStatusesByWorkflowIds,
} from "./services/MediaLifecycleService.js";
import { resolveMediaMetadata } from "./services/mediaMetadataResolver.js";
import {
    saveTypeRegistry,
    SAVE_TYPES,
    RETENTION_POLICIES,
    resolveUploadPolicyForSaveType,
} from "./services/saveTypes.js";
import {
    setMediaServices,
    getMediaRepository as getAccessorMediaRepository,
    getMediaService as getAccessorMediaService,
} from "./services/serviceAccessor.js";
import { SourceResolver } from "./ingestion/SourceResolver.js";
import {
    DEFAULT_IMAGE_MIMES,
    DEFAULT_VIDEO_MIMES,
    DEFAULT_AUDIO_MIMES,
    DEFAULT_MAX_AUDIO_SIZE,
    DEFAULT_MAX_AUDIO_DURATION_SEC,
    DEFAULT_UPLOAD_POLICY,
    GENERATED_OUTPUT_UPLOAD_POLICY,
    AUDIO_UPLOAD_POLICY,
    CLIP_VIDEO_UPLOAD_POLICY,
    UPLOAD_POLICIES,
    createUploadPolicy,
    resolveMiddlewarePolicy,
} from "./ingestion/UploadPolicy.js";
import { createDefaultStorageService } from "./storage/storageFactory.js";
import { StorageService } from "./storage/StorageService.js";
import { StoragePathResolver, storagePathResolver } from "./storage/StoragePathResolver.js";

const mediaToolsLogger = createLogger("media-tools");

// Pure media-module singletons
let _storageService = null;
let _mediaUploadService = null;

export function configureMedia(services = {}) {
    if (services.storageService) _storageService = services.storageService;
    if (services.mediaUploadService) _mediaUploadService = services.mediaUploadService;
    setMediaServices({
        db: services.db,
        mediaRepo: services.mediaRepo || services.mediaRepository,
        mediaService: services.mediaService,
        storageService: services.storageService,
        mediaUploadService: services.mediaUploadService,
        resolveProjectId: services.resolveProjectId,
        assertOwnsFn: services.assertOwnsFn,
    });
}

export function getMediaRepository() {
    return getAccessorMediaRepository();
}

export function getMediaService() {
    return getAccessorMediaService();
}

export function getStorageService() {
    if (!_storageService) {
        _storageService = createDefaultStorageService();
    }
    return _storageService;
}

function getInternalMediaUploadService() {
    if (!_mediaUploadService) {
        _mediaUploadService = new MediaUploadService({ storageService: getStorageService() });
    }
    return _mediaUploadService;
}

// ── Shared Pure Media Predicates ──────────────────────────────────────────────

export function isValidHttpUrl(value) {
    if (typeof value !== "string") return false;
    const trimmed = value.trim();
    return trimmed.startsWith("http://") || trimmed.startsWith("https://");
}

export function isCompletedHttpMedia(item) {
    return Boolean(
        item &&
        item.status === MEDIA_WORKFLOW_STATUS.SUCCESS &&
        isValidHttpUrl(item.url)
    );
}

// ── Internal Pure Helpers ─────────────────────────────────────────────────────

function isAlreadyInOwnStorage(source) {
    if (typeof source !== "string") return false;
    const base = (envConfig.rawSupabaseUrl || "").trim().replace(/\/+$/, "");
    if (!base) return false;
    return source.trim().startsWith(`${base}/storage/v1/object/`);
}

function assertPlaceholderCompletable(existingMedia, mediaId) {
    if (!existingMedia) return;
    const status = existingMedia.status;
    const isTerminalOrInactive =
        status === MEDIA_WORKFLOW_STATUS.FAILED ||
        existingMedia.hold_expired === true ||
        (typeof status === "string" &&
            status !== MEDIA_WORKFLOW_STATUS.PROCESSING &&
            status !== "pending");

    if (isTerminalOrInactive) {
        throw new MediaConflictError(
            `Cannot complete media "${mediaId}" because its placeholder is no longer in-flight (status: "${status || "unknown"}", hold_expired: ${Boolean(existingMedia.hold_expired)})`,
            {
                code: "HOLD_EXPIRED",
                statusCode: 409,
                context: { mediaId, status },
            }
        );
    }
}

// ── Pure Media DTO Tools ──────────────────────────────────────────────────────

/**
 * Creates a pending placeholder media record in `public.media`.
 * Accepts an optional `onCreated` async hook so callers can perform entity-specific
 * junction linking outside this module without coupling `internal/media/` to peer entities.
 *
 * @param {Object} params
 * @param {string} params.userId
 * @param {string} [params.saveType="default"]
 * @param {string} [params.stepId="upload"]
 * @param {number} [params.width]
 * @param {number} [params.height]
 * @param {string|null} [params.projectId=null]
 * @param {string} [params.mediaType]
 * @param {string} [params.media_type]
 * @param {Object|null} [params.mediaRepository=null]
 * @param {Function|null} [params.onCreated=null]
 * @returns {Promise<{ mediaId: string, status: string, stepId: string, width: number|null, height: number|null, projectId: string|null }>}
 */
export async function createPendingMedia({
    userId,
    saveType = "default",
    stepId = "upload",
    width = undefined,
    height = undefined,
    projectId = null,
    mediaType = undefined,
    media_type = undefined,
    mediaRepository = null,
    onCreated = null,
} = {}) {
    if (!userId) {
        throw new MediaValidationError("userId is required to create pending media");
    }

    const explicitMediaType = media_type ?? mediaType;
    const isAudio = explicitMediaType === "audio" || saveType === "audio_output";
    const resolvedMediaType = explicitMediaType !== undefined ? explicitMediaType : (isAudio ? "audio" : undefined);
    const resolvedWidth = isAudio ? (width != null && Number(width) > 0 ? Number(width) : null) : (width ?? 1024);
    const resolvedHeight = isAudio ? (height != null && Number(height) > 0 ? Number(height) : null) : (height ?? 1024);

    const repo = mediaRepository || getMediaRepository();
    const media = await repo.createMedia({
        project_id: projectId,
        user_id: userId,
        step_id: stepId,
        url: null,
        width: resolvedWidth,
        height: resolvedHeight,
        status: "processing",
        ...(resolvedMediaType !== undefined ? { media_type: resolvedMediaType } : {}),
    });

    if (media?.id && typeof onCreated === "function") {
        await onCreated({ media, mediaId: media.id, stepId, projectId });
    }

    return {
        mediaId: media.id,
        status: media.status || "processing",
        stepId: media.step_id || stepId,
        width: isAudio ? (media.width ?? null) : (media.width || resolvedWidth),
        height: isAudio ? (media.height ?? null) : (media.height || resolvedHeight),
        projectId: media.project_id || projectId,
        ...(resolvedMediaType !== undefined ? { mediaType: resolvedMediaType, media_type: resolvedMediaType } : {}),
    };
}

/**
 * Completes a pending placeholder media record in `public.media` with its final URL and metadata,
 * enforces fail-closed protection against terminal failed/expired placeholders, and invokes
 * an optional non-fatal `onCompleted` hook for caller-managed entity linking.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {string} params.url
 * @param {string|null} [params.finalPrompt=null]
 * @param {string|null} [params.characterDescription=null]
 * @param {Object} [params.metadata={}]
 * @param {string} [params.role="output"]
 * @param {string} [params.saveType="default"]
 * @param {string|null} [params.stepId=null]
 * @param {Object|null} [params.mediaRepository=null]
 * @param {Function|null} [params.onCompleted=null]
 * @returns {Promise<Object>} Plain completed media DTO
 */
export async function completeMedia({
    mediaId,
    url,
    finalPrompt = null,
    characterDescription = null,
    metadata = {},
    role = "output",
    saveType = "default",
    stepId = null,
    mediaRepository = null,
    onCompleted = null,
    allowOverwrite = false,
} = {}) {
    if (!mediaId) throw new MediaValidationError("mediaId is required for completeMedia");
    if (!url) throw new MediaValidationError("url is required for completeMedia");

    const repo = mediaRepository || getMediaRepository();
    const updateFn =
        typeof repo?.updateMedia === "function"
            ? repo.updateMedia.bind(repo)
            : typeof repo?.updateFields === "function"
                ? repo.updateFields.bind(repo)
                : null;

    if (!updateFn) {
        throw new MediaValidationError("MediaRepository is not configured for completeMedia");
    }

    let existingMedia = null;
    if (typeof repo?.findById === "function") {
        existingMedia = await repo.findById(mediaId).catch(() => null);
    }

    if (allowOverwrite !== true) {
        assertPlaceholderCompletable(existingMedia, mediaId);
    }

    const meta = metadata && typeof metadata === "object" ? metadata : {};
    let mergedConfig;
    if (existingMedia?.generation_config && typeof existingMedia.generation_config === "object") {
        const baseConfig = { ...existingMedia.generation_config };
        if (finalPrompt && baseConfig.prompt && finalPrompt !== baseConfig.prompt) {
            baseConfig.prompt_optimized = finalPrompt;
        } else {
            delete baseConfig.prompt_optimized;
        }
        if (characterDescription) {
            baseConfig.character_description = characterDescription;
        }
        if (meta.provider) {
            baseConfig.provider = meta.provider;
        }
        if (meta.model && !baseConfig.model) {
            baseConfig.model = meta.model;
        }
        mergedConfig = baseConfig;
    } else if (characterDescription || meta.provider || meta.model) {
        mergedConfig = {
            ...(finalPrompt ? { prompt_optimized: finalPrompt } : {}),
            ...(characterDescription ? { character_description: characterDescription } : {}),
            ...(meta.provider ? { provider: meta.provider } : {}),
            ...(meta.model ? { model: meta.model } : {}),
        };
    }

    const optionalMeta = extractOptionalMediaMetadata(meta);
    const isAudio =
        optionalMeta.media_type === "audio" ||
        saveType === "audio_output" ||
        (typeof optionalMeta.mime_type === "string" && optionalMeta.mime_type.toLowerCase().startsWith("audio/"));

    if (isAudio && optionalMeta.media_type === undefined) {
        optionalMeta.media_type = "audio";
    }

    const dimensionPatch = isAudio
        ? {
            width: meta.width != null && Number(meta.width) > 0 ? Number(meta.width) : null,
            height: meta.height != null && Number(meta.height) > 0 ? Number(meta.height) : null,
          }
        : {
            ...(meta.width || existingMedia?.width ? { width: meta.width || existingMedia.width } : {}),
            ...(meta.height || existingMedia?.height ? { height: meta.height || existingMedia.height } : {}),
          };

    const updated = await updateFn(mediaId, {
        url,
        status: MEDIA_WORKFLOW_STATUS.SUCCESS,
        error_message: null,
        ...dimensionPatch,
        ...optionalMeta,
        ...(mergedConfig && Object.keys(mergedConfig).length > 0 ? { generation_config: mergedConfig } : {}),
    });

    if (typeof onCompleted === "function") {
        try {
            await onCompleted({
                mediaId,
                updated,
                existingMedia,
                role,
                stepId,
                url,
                saveType,
                metadata: meta,
            });
        } catch (hookErr) {
            mediaToolsLogger.warn(
                {
                    event: "media.complete_media.hook_failed",
                    mediaId,
                    role,
                    err: hookErr?.message,
                },
                "[MediaTools] Non-fatal post-completion hook failure after completing media"
            );
        }
    }

    const resolvedWidth = isAudio
        ? (updated?.width ?? null)
        : (updated?.width || meta.width || existingMedia?.width);
    const resolvedHeight = isAudio
        ? (updated?.height ?? null)
        : (updated?.height || meta.height || existingMedia?.height);

    return {
        mediaId: updated?.id || mediaId,
        id: updated?.id || mediaId,
        url: updated?.url || url,
        ...(isAudio
            ? { width: resolvedWidth, height: resolvedHeight }
            : {
                ...(resolvedWidth ? { width: resolvedWidth } : {}),
                ...(resolvedHeight ? { height: resolvedHeight } : {}),
              }),
        ...optionalMeta,
        prompt: finalPrompt || null,
        role,
        save_type: saveType,
        ...(characterDescription ? { character_description: characterDescription } : {}),
        status: updated?.status || MEDIA_WORKFLOW_STATUS.SUCCESS,
        metadata: meta,
    };
}

/**
 * Persists external media (e.g., from provider temp URL or raw buffer) to Storage
 * (idempotently skipping upload when already stored in our own bucket), extracts real dimensions,
 * commits via `completeMedia()`, and discards the uploaded storage object if DB commit fails.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {string|Buffer} params.source
 * @param {string} params.userId
 * @param {string} [params.saveType="default"]
 * @param {string} [params.role="output"]
 * @param {string|null} [params.finalPrompt=null]
 * @param {string|null} [params.characterDescription=null]
 * @param {Object} [params.metadata={}]
 * @param {string|null} [params.stepId=null]
 * @param {Object|null} [params.mediaRepository=null]
 * @param {Object|null} [params.uploadService=null]
 * @param {Function|null} [params.onCompleted=null]
 * @returns {Promise<Object>} Plain completed media DTO
 */
export async function persistExternalMedia({
    mediaId,
    source,
    userId,
    saveType = "default",
    role = "output",
    finalPrompt = null,
    characterDescription = null,
    metadata = {},
    stepId = null,
    mediaRepository = null,
    uploadService = null,
    onCompleted = null,
    allowOverwrite = false,
} = {}) {
    if (!mediaId) throw new MediaValidationError("mediaId is required for persistExternalMedia");
    if (!source) throw new MediaValidationError("source is required for persistExternalMedia");
    if (!userId) throw new MediaValidationError("userId is required for persistExternalMedia");

    const repo = mediaRepository || getMediaRepository();
    if (allowOverwrite !== true && typeof repo?.findById === "function") {
        const existingMedia = await repo.findById(mediaId).catch(() => null);
        assertPlaceholderCompletable(existingMedia, mediaId);
    }

    const baseMeta = metadata && typeof metadata === "object" ? { ...metadata } : {};
    const effectiveFinalPrompt = finalPrompt ?? baseMeta.prompt ?? null;
    const effectiveCharDesc = characterDescription ?? baseMeta.character_description ?? null;
    const effectiveRole = role || baseMeta.role || "output";

    let finalUrl = typeof source === "string" ? source.trim() : null;
    let uploadedStorageKey = null;
    let realWidth = baseMeta.width || null;
    let realHeight = baseMeta.height || null;
    let realRatio = baseMeta.ratio || null;
    let uploadedMeta = {};
    const uploader = uploadService || getInternalMediaUploadService();

    if (!isAlreadyInOwnStorage(source)) {
        const stConfig = saveTypeRegistry.get(saveType);
        const folder = stConfig?.storageFolder || "uploads";
        const uploadPolicy = resolveUploadPolicyForSaveType(saveType);

        const uploadResult = await uploader.upload({
            files: [source],
            policy: uploadPolicy,
            userId,
            folder,
        });

        const uploadedList = Array.isArray(uploadResult) ? uploadResult : uploadResult?.uploaded;
        const uploaded = Array.isArray(uploadedList) ? uploadedList[0] : null;
        if (!uploaded || !uploaded.url) {
            throw new MediaStorageError("Failed to persist media to cloud storage");
        }

        finalUrl = uploaded.url;
        uploadedStorageKey = uploaded.storageKey || uploaded.key || null;
        uploadedMeta = extractOptionalMediaMetadata(uploaded);
        if (uploadedMeta.media_type === "audio") {
            realWidth = null;
            realHeight = null;
            realRatio = null;
        } else {
            if (uploaded.width) realWidth = uploaded.width;
            if (uploaded.height) realHeight = uploaded.height;
            if (uploaded.ratio) realRatio = uploaded.ratio;
        }
    }

    const isAudioPersist =
        uploadedMeta.media_type === "audio" ||
        baseMeta.media_type === "audio" ||
        baseMeta.mediaType === "audio" ||
        saveType === "audio_output";

    const mergedMeta = {
        ...baseMeta,
        ...uploadedMeta,
        ...(isAudioPersist
            ? {
                media_type: "audio",
                width: null,
                height: null,
              }
            : {
                ...(realWidth ? { width: realWidth } : {}),
                ...(realHeight ? { height: realHeight } : {}),
              }),
        ...(uploadedStorageKey ? { storageKey: uploadedStorageKey } : {}),
    };

    try {
        const completed = await completeMedia({
            mediaId,
            url: finalUrl,
            finalPrompt: effectiveFinalPrompt,
            characterDescription: effectiveCharDesc,
            metadata: mergedMeta,
            role: effectiveRole,
            saveType,
            stepId,
            mediaRepository: repo,
            onCompleted,
            allowOverwrite,
        });

        const isAudioOutput =
            isAudioPersist ||
            completed.media_type === "audio";
        const finalWidth = isAudioOutput ? (completed.width ?? null) : (completed.width || realWidth || null);
        const finalHeight = isAudioOutput ? (completed.height ?? null) : (completed.height || realHeight || null);
        return {
            ...completed,
            ...(isAudioOutput
                ? { width: finalWidth, height: finalHeight }
                : {
                    ...(finalWidth ? { width: finalWidth } : {}),
                    ...(finalHeight ? { height: finalHeight } : {}),
                  }),
            ratio: isAudioOutput
                ? null
                : (realRatio || (finalWidth && finalHeight ? calculateAspectRatio(finalWidth, finalHeight) : null)),
        };
    } catch (commitErr) {
        if (uploadedStorageKey && typeof uploader?.discard === "function") {
            await uploader.discard([uploadedStorageKey]).catch((discardErr) => {
                mediaToolsLogger.error(
                    {
                        event: "media.persist_external.discard_failed",
                        mediaId,
                        storageKey: uploadedStorageKey,
                        err: discardErr?.message,
                    },
                    "[MediaTools] Compensating storage discard failed after DB commit error"
                );
            });
        }
        throw commitErr;
    }
}

/**
 * Marks a media record as failed.
 * Multi-save safety guard: NEVER overwrites a terminal `status === "success"` row.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {string} [params.errorCode="MEDIA_FAILED"]
 * @param {string|null} [params.errorMessage=null]
 * @param {Object|null} [params.mediaRepository=null]
 * @returns {Promise<{ mediaId: string, status: string, errorCode: string, errorMessage?: string|null, skipped?: boolean }>}
 */
export async function markMediaFailed({
    mediaId,
    errorCode = "MEDIA_FAILED",
    errorMessage = null,
    mediaRepository = null,
} = {}) {
    if (!mediaId) throw new MediaValidationError("mediaId is required for markMediaFailed");

    const repo = mediaRepository || getMediaRepository();
    const finalMessage = errorMessage || errorCode;

    if (typeof repo?.findById === "function") {
        const existing = await repo.findById(mediaId).catch(() => null);
        if (existing?.status === MEDIA_WORKFLOW_STATUS.SUCCESS) {
            return {
                mediaId,
                status: MEDIA_WORKFLOW_STATUS.SUCCESS,
                errorCode,
                errorMessage: null,
                skipped: true,
            };
        }
    }

    if (typeof repo?.failMediaIfNotSuccess === "function") {
        const updated = await repo.failMediaIfNotSuccess(mediaId, finalMessage);
        if (!updated) {
            return {
                mediaId,
                status: MEDIA_WORKFLOW_STATUS.SUCCESS,
                errorCode,
                errorMessage: null,
                skipped: true,
            };
        }
    } else {
        await repo.updateFields(mediaId, {
            status: "failed",
            error_message: finalMessage,
        });
    }

    return {
        mediaId,
        status: "failed",
        errorCode,
        errorMessage: finalMessage,
    };
}

/**
 * Retrieves public URLs and status for a list of media IDs.
 *
 * @param {string[]} mediaIds
 * @param {Object} [options]
 * @param {Object|null} [options.mediaRepository=null]
 * @returns {Promise<Array<{ mediaId: string, url: string|null, status: string, width: number|null, height: number|null }>>}
 */
export async function getMediaUrls(mediaIds = [], { mediaRepository = null } = {}) {
    if (!Array.isArray(mediaIds) || mediaIds.length === 0) return [];

    const repo = mediaRepository || getMediaRepository();
    const rows = await repo.findByIds(mediaIds);

    return rows.map((r) => {
        const meta = r.metadata && typeof r.metadata === "object" ? r.metadata : {};
        const durationMs = r.duration_ms !== undefined ? r.duration_ms : meta.duration_ms;
        const fps = r.fps !== undefined ? r.fps : meta.fps;
        const hasAudio = r.has_audio !== undefined ? r.has_audio : meta.has_audio;
        const codec = r.codec !== undefined ? r.codec : meta.codec;
        const thumbnailUrl = r.thumbnail_url !== undefined ? r.thumbnail_url : meta.thumbnail_url;
        return {
            mediaId: r.id,
            url: r.url || null,
            status: r.status || "unknown",
            width: r.width !== undefined ? r.width : (meta.width ?? null),
            height: r.height !== undefined ? r.height : (meta.height ?? null),
            ...(r.step_id ? { stepId: r.step_id, step_id: r.step_id } : {}),
            ...(r.mime_type ? { mimeType: r.mime_type, mime_type: r.mime_type } : {}),
            ...(r.media_type ? { mediaType: r.media_type, media_type: r.media_type } : {}),
            ...(durationMs !== undefined ? { durationMs, duration_ms: durationMs } : {}),
            ...(fps !== undefined ? { fps } : {}),
            ...(hasAudio !== undefined ? { hasAudio, has_audio: hasAudio } : {}),
            ...(codec !== undefined ? { codec } : {}),
            ...(r.file_size !== undefined ? { fileSize: r.file_size, file_size: r.file_size } : {}),
            ...(thumbnailUrl !== undefined ? { thumbnailUrl, thumbnail_url: thumbnailUrl } : {}),
            ...(Object.keys(meta).length > 0 ? { metadata: meta } : {}),
        };
    });
}

/**
 * Resolves a single media record by ID.
 *
 * @param {string} mediaId
 * @param {Object} [options]
 * @param {Object|null} [options.mediaRepository=null]
 * @returns {Promise<Object|null>} Plain DTO or null
 */
export async function getMediaById(mediaId, { mediaRepository = null } = {}) {
    if (!mediaId) return null;
    const repo = mediaRepository || getMediaRepository();
    const record = await repo.findById(mediaId);
    if (!record) return null;

    const meta = record.metadata && typeof record.metadata === "object" ? record.metadata : {};
    const durationMs = record.duration_ms !== undefined ? record.duration_ms : meta.duration_ms;
    const fps = record.fps !== undefined ? record.fps : meta.fps;
    const hasAudio = record.has_audio !== undefined ? record.has_audio : meta.has_audio;
    const codec = record.codec !== undefined ? record.codec : meta.codec;
    const thumbnailUrl = record.thumbnail_url !== undefined ? record.thumbnail_url : meta.thumbnail_url;

    return {
        id: record.id,
        url: record.url,
        width: record.width !== undefined ? record.width : (meta.width ?? null),
        height: record.height !== undefined ? record.height : (meta.height ?? null),
        status: record.status,
        stepId: record.step_id,
        ...(record.step_id ? { step_id: record.step_id } : {}),
        ...(record.mime_type ? { mimeType: record.mime_type, mime_type: record.mime_type } : {}),
        ...(record.media_type ? { mediaType: record.media_type, media_type: record.media_type } : {}),
        ...(durationMs !== undefined ? { durationMs, duration_ms: durationMs } : {}),
        ...(fps !== undefined ? { fps } : {}),
        ...(hasAudio !== undefined ? { hasAudio, has_audio: hasAudio } : {}),
        ...(codec !== undefined ? { codec } : {}),
        ...(record.file_size !== undefined ? { fileSize: record.file_size, file_size: record.file_size } : {}),
        ...(thumbnailUrl !== undefined ? { thumbnailUrl, thumbnail_url: thumbnailUrl } : {}),
        ...(Object.keys(meta).length > 0 ? { metadata: meta } : {}),
        projectId: record.project_id,
        createTime: record.create_time,
        errorMessage: record.error_message,
    };
}

/**
 * Deletes an orphan `public.media` row after enforcing the in-flight processing guard.
 * Uses `repo.reapIfOrphan(mediaId)` when available, falling back to `repo.deleteById(mediaId)`.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {Object|null} [params.mediaRepository=null]
 * @returns {Promise<{ deleted: boolean, preserved?: boolean, mediaId: string, remainingLinks?: number, storageUrl?: string|null }>}
 */
export async function reapOrphanMedia({ mediaId, mediaRepository = null } = {}) {
    if (!mediaId) throw new MediaValidationError("mediaId is required for reapOrphanMedia");

    const repo = mediaRepository || getMediaRepository();
    if (typeof repo?.findById === "function") {
        const record = await repo.findById(mediaId);
        if (isMediaInFlight(record)) {
            throw new MediaConflictError("Cannot delete media while it is still processing", {
                context: { mediaId, status: record.status },
            });
        }
    }

    if (typeof repo?.reapIfOrphan === "function") {
        const result = await repo.reapIfOrphan(mediaId);
        if (result && typeof result === "object" && result.deleted === false) {
            return {
                deleted: false,
                preserved: true,
                mediaId,
                remainingLinks: Number(result.remainingLinks ?? result.remaining_links ?? 0),
                storageUrl: result.storageUrl || null,
            };
        }
        return {
            deleted: true,
            mediaId,
            remainingLinks: 0,
            storageUrl: result?.storageUrl || null,
        };
    }

    await repo.deleteById(mediaId);
    return {
        deleted: true,
        mediaId,
        remainingLinks: 0,
        storageUrl: null,
    };
}

// ── Pure Media Module Surface Exports ─────────────────────────────────────────

export {
    // Repositories & Services
    MediaRepository,
    MediaService,
    toV1MediaDto,
    MediaUploadService,
    MediaWorkflowLifecycleService,
    resolveMediaMetadata,
    SourceResolver,
    createDefaultStorageService,
    StorageService,
    StoragePathResolver,
    storagePathResolver,

    // Status & Lifecycle Helpers
    MEDIA_WORKFLOW_STATUS,
    MEDIA_IN_FLIGHT_STATUSES,
    isMediaInFlight,
    isMediaFailed,
    hasInFlightMedia,
    areAllWorkflowMediaFailed,
    extractOptionalMediaMetadata,
    failWorkflowPendingMedia,
    getMediaStatusesByWorkflowIds,

    // Upload Policies & Save Types
    DEFAULT_IMAGE_MIMES,
    DEFAULT_VIDEO_MIMES,
    DEFAULT_AUDIO_MIMES,
    DEFAULT_MAX_AUDIO_SIZE,
    DEFAULT_MAX_AUDIO_DURATION_SEC,
    DEFAULT_UPLOAD_POLICY,
    GENERATED_OUTPUT_UPLOAD_POLICY,
    AUDIO_UPLOAD_POLICY,
    CLIP_VIDEO_UPLOAD_POLICY,
    UPLOAD_POLICIES,
    createUploadPolicy,
    resolveMiddlewarePolicy,
    saveTypeRegistry,
    SAVE_TYPES,
    RETENTION_POLICIES,
    resolveUploadPolicyForSaveType,
};
