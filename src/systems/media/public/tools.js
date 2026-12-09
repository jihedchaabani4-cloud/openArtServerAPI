/**
 * System 4: Media & Storage — Public Tools Gateway (Rule 1, Rule 8)
 *
 * @description Exposes clean DTO operations for media creation, external media persistence,
 * linking, URL resolution, asset upload, and storage management.
 */

import { createLogger, envConfig, calculateAspectRatio } from "#shared";
import * as identityTools from "#identity/tools";
import { saveTypeRegistry } from "../internal/core/services/saveTypes.js";
import { MediaRepository } from "../internal/core/db/MediaRepository.js";
import { WorkflowRepository } from "../internal/assets/db/WorkflowRepository.js";
import { WorkflowMediaRepository, AssetMediaRepository } from "../internal/assets/db/WorkflowMediaRepository.js";
import { createMediaInWorkflow } from "../internal/assets/db/workflowMediaLinker.js";
import {
    markMediaFailed as internalMarkMediaFailed,
    createGenerationPlaceholderAtomic,
    createAssetPlaceholderAtomic,
    appendMediaToWorkflow,
    appendMediaToAsset,
} from "../internal/assets/db/workflowMediaOps.js";
import { createDefaultStorageService } from "../internal/core/storage/storageFactory.js";
import { MediaUploadService } from "../internal/core/services/MediaUploadService.js";
import { AssetUploadService } from "../internal/assets/services/AssetUploadService.js";
import { WorkflowService } from "../internal/assets/services/WorkflowService.js";
import { WorkflowMediaService } from "../internal/assets/services/WorkflowMediaService.js";
import { WorkflowAuthorizationService } from "../internal/assets/services/WorkflowAuthorizationService.js";
import { toAssetDto } from "../internal/assets/services/assetDto.js";
import { assertMediaUsable, assertAllowedMediaType } from "../internal/assets/services/mediaGuards.js";
import { setAssetsServices } from "../internal/assets/services/serviceAccessor.js";
import {
    GENERATED_OUTPUT_UPLOAD_POLICY,
    ELEMENT_REFERENCE_UPLOAD_POLICY,
    ELEMENT_SHEET_UPLOAD_POLICY,
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
} from "../internal/core/ingestion/UploadPolicy.js";
import { MediaService } from "../internal/core/services/MediaService.js";
import {
    MediaWorkflowLifecycleService,
    MEDIA_WORKFLOW_STATUS,
    isMediaInFlight,
    hasInFlightMedia,
    areAllWorkflowMediaFailed,
    extractOptionalMediaMetadata,
} from "../internal/core/services/MediaLifecycleService.js";
import { resolveMediaMetadata } from "../internal/core/services/mediaMetadataResolver.js";
import {
    setMediaServices,
    getMediaRepository as getAccessorMediaRepository,
} from "../internal/core/services/serviceAccessor.js";
import {
    MediaError,
    MediaValidationError,
    MediaNotFoundError,
    MediaConflictError,
    MediaStorageError,
    MediaUploadError,
    MediaQuotaError,
    ValidationError,
    UploadError,
    QuotaError,
    isWorkflowReferenceQuotaError,
} from "../internal/errors.js";
import { CharacterRepository, characterRepository } from "../internal/characters/db/CharacterRepository.js";
import { CharacterMediaRepository, characterMediaRepository } from "../internal/characters/db/CharacterMediaRepository.js";
import { CharacterService } from "../internal/characters/services/CharacterService.js";
import { CharacterMediaService } from "../internal/characters/services/CharacterMediaService.js";
import {
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
} from "../internal/characters/services/characterMediaDto.js";
import {
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
} from "../internal/characters/errors.js";
import { setCharacterServices } from "../internal/characters/services/serviceAccessor.js";
import { ElementRepository, elementRepository } from "../internal/elements/db/ElementRepository.js";
import { ElementMediaRepository, elementMediaRepository } from "../internal/elements/db/ElementMediaRepository.js";
import { ElementService } from "../internal/elements/services/ElementService.js";
import { ElementMediaService } from "../internal/elements/services/ElementMediaService.js";
import { ElementAnalysisService } from "../internal/elements/services/ElementAnalysisService.js";
import {
    ElementsError,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsConflictError,
    ElementsUnauthorizedError,
} from "../internal/elements/errors.js";
import { setElementServices } from "../internal/elements/services/serviceAccessor.js";

const mediaToolsLogger = createLogger("media-tools");

// Singletons managed by the media system
let _workflowMediaRepo = null;
let _storageService = null;
let _mediaUploadService = null;
let _assetUploadService = null;

export function configureAssets(services = {}) {
    setAssetsServices(services);
    const mediaBridge = {};
    if (services.assetUploadService) mediaBridge.assetUploadService = services.assetUploadService;
    if (services.workflowService) mediaBridge.workflowService = services.workflowService;
    if (services.db) mediaBridge.db = services.db;
    if (Object.keys(mediaBridge).length > 0) {
        setMediaServices(mediaBridge);
    }
}

export function configureMedia(services = {}) {
    if (services.assetUploadService) _assetUploadService = services.assetUploadService;
    if (services.storageService) _storageService = services.storageService;
    if (services.mediaUploadService) _mediaUploadService = services.mediaUploadService;
    if (services.assetMediaRepository) _workflowMediaRepo = services.assetMediaRepository;
    else if (services.workflowMediaRepository) _workflowMediaRepo = services.workflowMediaRepository;
    else if (services.db?.assetMedia) _workflowMediaRepo = services.db.assetMedia;
    else if (services.db?.workflowMedia) _workflowMediaRepo = services.db.workflowMedia;
    if (services.elementService || services.elementMediaService) {
        setElementServices(services);
    }
    setMediaServices(services);
    setAssetsServices(services);
}

export function configureElements(services = {}) {
    setElementServices(services);
}

export function getMediaRepository() {
    return getAccessorMediaRepository();
}

export function getWorkflowMediaRepository() {
    if (!_workflowMediaRepo) {
        _workflowMediaRepo = new WorkflowMediaRepository();
    }
    return _workflowMediaRepo;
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

// ── Pure DTO Tool Functions (Rule 8) ──────────────────────────────────────────

/**
 * Creates a pending placeholder media record in `public.media` and links it to a workflow.
 *
 * @param {Object} params
 * @param {string} params.userId
 * @param {string} [params.workflowId]
 * @param {string} [params.saveType="default"]
 * @param {string} [params.role="output"]
 * @param {string} [params.stepId="upload"]
 * @param {number} [params.width=1024]
 * @param {number} [params.height=1024]
 * @param {string} [params.projectId]
 * @returns {Promise<{ mediaId: string, status: string, stepId: string, width: number, height: number }>}
 */
export async function createPendingMedia({
    userId,
    assetId = null,
    workflowId = null,
    saveType = "default",
    role = "output",
    stepId = "upload",
    width = undefined,
    height = undefined,
    projectId = null,
    mediaType = undefined,
    media_type = undefined,
} = {}) {
    if (!userId) {
        throw new MediaValidationError("userId is required to create pending media");
    }

    const resolvedAssetId = assetId || workflowId || null;
    const explicitMediaType = media_type ?? mediaType;
    const isAudio = explicitMediaType === "audio" || saveType === "audio_output";
    const resolvedMediaType = explicitMediaType !== undefined ? explicitMediaType : (isAudio ? "audio" : undefined);
    const resolvedWidth = isAudio ? (width != null && Number(width) > 0 ? Number(width) : null) : (width ?? 1024);
    const resolvedHeight = isAudio ? (height != null && Number(height) > 0 ? Number(height) : null) : (height ?? 1024);

    const repo = getMediaRepository();
    const media = await repo.createMedia({
        project_id: projectId,
        step_id: stepId,
        url: null,
        width: resolvedWidth,
        height: resolvedHeight,
        status: "processing",
        ...(resolvedMediaType !== undefined ? { media_type: resolvedMediaType } : {}),
    });

    if (resolvedAssetId && media?.id) {
        const wfMediaRepo = getWorkflowMediaRepository();
        await wfMediaRepo.linkMedia({
            assetId: resolvedAssetId,
            workflowId: resolvedAssetId,
            mediaId: media.id,
            role,
            stepId,
        });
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

function isAlreadyInOwnStorage(source) {
    if (typeof source !== "string") return false;
    const base = (envConfig.rawSupabaseUrl || "").trim().replace(/\/+$/, "");
    if (!base) return false;
    return source.trim().startsWith(`${base}/storage/v1/object/`);
}

function deriveAllowedTypesFromMimes(mimes = []) {
    const types = new Set();
    for (const m of mimes) {
        if (typeof m !== "string") continue;
        const lower = m.toLowerCase();
        if (lower.startsWith("image/")) types.add("image");
        else if (lower.startsWith("video/")) types.add("video");
        else if (lower.startsWith("audio/")) types.add("audio");
    }
    return types.size > 0 ? [...types] : ["image", "video", "audio"];
}

function resolveUploadPolicyForSaveType(saveType) {
    const normalized = typeof saveType === "string" ? saveType.trim().toLowerCase() : "";
    if (!normalized || normalized === "default") {
        return GENERATED_OUTPUT_UPLOAD_POLICY;
    }

    const stConfig = saveTypeRegistry.get(normalized);
    if (!stConfig) {
        return GENERATED_OUTPUT_UPLOAD_POLICY;
    }

    const allowedMimeTypes = Object.freeze([
        ...(stConfig.allowedMimeTypes || GENERATED_OUTPUT_UPLOAD_POLICY.allowedMimeTypes || []),
    ]);
    const allowedTypes = Object.freeze(deriveAllowedTypesFromMimes(allowedMimeTypes));
    const maxSizeBytes = stConfig.maxSizeBytes || GENERATED_OUTPUT_UPLOAD_POLICY.maxVideoSize || 100 * 1024 * 1024;

    return Object.freeze({
        ...GENERATED_OUTPUT_UPLOAD_POLICY,
        allowedTypes,
        allowedMimeTypes,
        maxImageSize: allowedTypes.includes("image")
            ? Math.max(GENERATED_OUTPUT_UPLOAD_POLICY.maxImageSize || 0, Math.min(maxSizeBytes, 50 * 1024 * 1024))
            : 0,
        maxVideoSize: allowedTypes.includes("video")
            ? Math.max(GENERATED_OUTPUT_UPLOAD_POLICY.maxVideoSize || 0, maxSizeBytes)
            : 0,
        maxAudioSize: allowedTypes.includes("audio")
            ? Math.max(GENERATED_OUTPUT_UPLOAD_POLICY.maxAudioSize || 50 * 1024 * 1024, maxSizeBytes)
            : 0,
        maxVideoDurationSec: GENERATED_OUTPUT_UPLOAD_POLICY.maxVideoDurationSec ?? 600,
        maxAudioDurationSec: GENERATED_OUTPUT_UPLOAD_POLICY.maxAudioDurationSec ?? 600,
        storageFolder: stConfig.storageFolder || GENERATED_OUTPUT_UPLOAD_POLICY.storageFolder || "uploads",
        preserveOriginal: true,
    });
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

/**
 * Persists external media (e.g., from provider temp URL or raw buffer) to Supabase Storage
 * (idempotently skipping upload when already stored in our own bucket), extracts real width/height,
 * commits via unified `completeMedia()` (preserving generation_config, is_primary, and in-flight DB guard),
 * and immediately discards the uploaded storage object if DB commit fails.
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
 * @param {string|null} [params.workflowId=null]
 * @param {string|null} [params.stepId=null]
 * @param {Object|null} [params.mediaRepository=null]
 * @param {Object|null} [params.workflowMediaRepository=null]
 * @param {Object|null} [params.uploadService=null]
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
    assetId = null,
    workflowId = null,
    stepId = null,
    mediaRepository = null,
    workflowMediaRepository = null,
    uploadService = null,
} = {}) {
    if (!mediaId) throw new MediaValidationError("mediaId is required for persistExternalMedia");
    if (!source) throw new MediaValidationError("source is required for persistExternalMedia");
    if (!userId) throw new MediaValidationError("userId is required for persistExternalMedia");

    const repo = mediaRepository || getMediaRepository();
    if (typeof repo?.findById === "function") {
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
            assetId: assetId || workflowId,
            workflowId: assetId || workflowId,
            stepId,
            mediaRepository: repo,
            workflowMediaRepository,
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
 * Completes a pending placeholder media record with its final asset URL and metadata,
 * enforces fail-closed protection against terminal failed/expired placeholders, and
 * ensures the canonical workflow_media role link exists.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {string} params.url
 * @param {string|null} [params.finalPrompt=null]
 * @param {string|null} [params.characterDescription=null]
 * @param {Object} [params.metadata={}]
 * @param {string} [params.role="output"]
 * @param {string} [params.saveType="default"]
 * @param {string|null} [params.workflowId=null]
 * @param {string|null} [params.stepId=null]
 * @param {Object|null} [params.mediaRepository=null]
 * @param {Object|null} [params.workflowMediaRepository=null]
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
    assetId = null,
    workflowId = null,
    stepId = null,
    mediaRepository = null,
    workflowMediaRepository = null,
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
        throw new MediaValidationError("MediaRepository is not configured in #media/tools for completeMedia");
    }

    let existingMedia = null;
    if (typeof repo?.findById === "function") {
        existingMedia = await repo.findById(mediaId).catch(() => null);
    }

    assertPlaceholderCompletable(existingMedia, mediaId);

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

    const parentAssetId = assetId || workflowId || existingMedia?.asset_id || existingMedia?.workflow_id || null;
    if (parentAssetId && role) {
        const wfRepo = workflowMediaRepository || getWorkflowMediaRepository();
        if (wfRepo && typeof wfRepo.linkMedia === "function") {
            try {
                const alreadyLinked =
                    typeof wfRepo.isMediaLinkedToWorkflow === "function"
                        ? await wfRepo.isMediaLinkedToWorkflow({
                              assetId: parentAssetId,
                              workflowId: parentAssetId,
                              mediaId,
                          })
                        : false;

                if (!alreadyLinked) {
                    await wfRepo.linkMedia({
                        assetId: parentAssetId,
                        workflowId: parentAssetId,
                        mediaId,
                        role,
                        stepId: stepId || parentAssetId || "save_media",
                    });
                }
            } catch (linkErr) {
                mediaToolsLogger.warn(
                    {
                        event: "media.complete_media.link_failed",
                        mediaId,
                        assetId: parentAssetId,
                        workflowId: parentAssetId,
                        role,
                        err: linkErr?.message,
                    },
                    "[MediaTools] Non-fatal asset_media link failure after completing media"
                );
            }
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
 * Marks a media record as failed.
 * Multi-save safety guard: NEVER overwrites a terminal `status === "success"` row.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {string} [params.errorCode="MEDIA_FAILED"]
 * @param {string} [params.errorMessage]
 * @param {Object|null} [params.mediaRepository]
 * @returns {Promise<{ mediaId: string, status: string, errorCode: string, errorMessage?: string|null, skipped?: boolean }>}
 */
export async function markMediaFailed(firstArg = {}, secondArg, thirdArg) {
    if (secondArg !== undefined || thirdArg !== undefined) {
        const db = firstArg;
        const legacyMediaId = secondArg;
        if (db?.media && legacyMediaId) {
            if (typeof db.media.findById === "function") {
                const existing = await db.media.findById(legacyMediaId).catch(() => null);
                if (existing?.status === MEDIA_WORKFLOW_STATUS.SUCCESS) {
                    return existing;
                }
            }
            if (typeof db.media.failMediaIfNotSuccess === "function") {
                const message =
                    thirdArg && typeof thirdArg.getDisplayMessage === "function"
                        ? thirdArg.getDisplayMessage()
                        : typeof thirdArg === "string"
                            ? thirdArg
                            : "sorry famam mouchkla 7awel a fuie momment";
                return db.media.failMediaIfNotSuccess(legacyMediaId, message).catch(() => null);
            }
        }
        return internalMarkMediaFailed(firstArg, secondArg, thirdArg);
    }

    const {
        mediaId,
        errorCode = "MEDIA_FAILED",
        errorMessage = null,
        mediaRepository = null,
    } = firstArg || {};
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
 * Links a media item to a workflow or entity in `workflow_media`.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {string} params.workflowId
 * @param {string} [params.role="output"]
 * @param {string|null} [params.stepId=null]
 * @param {boolean} [params.isPrimary=false]
 * @param {Object} [params.metadata]
 * @returns {Promise<Object>} Plain link record
 */
export async function linkMediaToEntity({
    mediaId,
    assetId = null,
    workflowId = null,
    role = "output",
    stepId = null,
    parentMediaId = null,
    isPrimary = false,
    metadata = {},
} = {}) {
    const resolvedAssetId = assetId || workflowId;
    if (!mediaId || !resolvedAssetId) {
        throw new MediaValidationError("mediaId and assetId/workflowId are required for linkMediaToEntity");
    }

    const wfRepo = getWorkflowMediaRepository();
    const result = await wfRepo.linkMedia({
        assetId: resolvedAssetId,
        workflowId: resolvedAssetId,
        mediaId,
        role,
        ...(stepId ? { stepId } : {}),
        ...(parentMediaId ? { parentMediaId } : {}),
        is_primary: isPrimary,
        metadata,
    });

    const returnedAssetId = result?.asset_id || result?.workflow_id || resolvedAssetId;
    return {
        assetId: returnedAssetId,
        workflowId: returnedAssetId,
        mediaId: result?.media_id || mediaId,
        role: result?.role || role,
        isPrimary: Boolean(result?.is_primary),
        ...(result?.version_number !== undefined && result?.version_number !== null ? { versionNumber: result.version_number } : {}),
    };
}

/**
 * Retrieves public URLs and status for a list of media IDs.
 *
 * @param {string[]} mediaIds
 * @returns {Promise<Array<{ mediaId: string, url: string|null, status: string, width: number, height: number }>>}
 */
export async function getMediaUrls(mediaIds = []) {
    if (!Array.isArray(mediaIds) || mediaIds.length === 0) return [];

    const repo = getMediaRepository();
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
 * @returns {Promise<Object|null>} Plain DTO or null
 */
export async function getMediaById(mediaId) {
    if (!mediaId) return null;
    const repo = getMediaRepository();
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

function isValidHttpUrl(value) {
    if (typeof value !== "string") return false;
    const trimmed = value.trim();
    return trimmed.startsWith("http://") || trimmed.startsWith("https://");
}

function isCompletedHttpMedia(item) {
    return Boolean(
        item &&
        item.status === MEDIA_WORKFLOW_STATUS.SUCCESS &&
        isValidHttpUrl(item.url)
    );
}

async function loadHydratedWorkflowMedia(workflowId, { workflowMediaRepository = null, mediaRepository = null } = {}) {
    if (!workflowId) return [];

    const wfRepo = workflowMediaRepository || getWorkflowMediaRepository();
    if (!wfRepo || typeof wfRepo.findByWorkflow !== "function") return [];

    let rawRows = [];
    try {
        rawRows = (await wfRepo.findByWorkflow(workflowId)) || [];
    } catch (err) {
        mediaToolsLogger.debug(
            { workflowId, err: err?.message },
            "[MediaTools] Unable to read workflow_media rows for visual lookup"
        );
        return [];
    }

    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

    let repo = mediaRepository;
    const getMediaRepoSafe = () => {
        if (repo) return repo;
        try {
            repo = getMediaRepository();
        } catch {
            repo = null;
        }
        return repo;
    };

    const hydrated = [];
    for (const item of rawRows) {
        if (!item) continue;
        if (item.status !== undefined || item.url !== undefined) {
            hydrated.push(item);
            continue;
        }
        const itemId = item.id || item.media_id;
        const activeMediaRepo = getMediaRepoSafe();
        if (itemId && typeof activeMediaRepo?.findById === "function") {
            const full = await activeMediaRepo.findById(itemId).catch(() => null);
            if (full) {
                hydrated.push({ ...item, ...full, id: full.id || itemId });
                continue;
            }
        }
        hydrated.push(item);
    }

    return hydrated;
}

function toWorkflowVisualDto(item) {
    const mediaId = item.id || item.media_id || null;
    const stepId = item.step_id || item.stepId || null;
    const mimeType = item.mime_type || item.mimeType || null;
    const mediaType = item.media_type || item.mediaType || null;
    const versionNumber = item.version_number ?? item.versionNumber ?? null;
    const parentMediaId = item.parent_media_id ?? item.parentMediaId ?? null;
    const mediaMeta =
        (item.mediaMetadata && typeof item.mediaMetadata === "object" ? item.mediaMetadata : null) ||
        (item.metadata && typeof item.metadata === "object" && ("width" in item.metadata || "height" in item.metadata || "duration_ms" in item.metadata)
            ? item.metadata
            : {});
    const width = item.width !== undefined ? item.width : (mediaMeta.width ?? null);
    const height = item.height !== undefined ? item.height : (mediaMeta.height ?? null);
    return {
        mediaId,
        id: mediaId,
        url: item.url.trim(),
        role: item.role || item.mediaRole || null,
        isPrimary: Boolean(item.is_primary || item.isPrimary),
        status: item.status,
        width,
        height,
        ...(versionNumber !== null ? { versionNumber, version_number: versionNumber } : {}),
        ...(parentMediaId !== null ? { parentMediaId, parent_media_id: parentMediaId } : {}),
        ...(stepId ? { stepId, step_id: stepId } : {}),
        ...(mimeType ? { mimeType, mime_type: mimeType } : {}),
        ...(mediaType ? { mediaType, media_type: mediaType } : {}),
    };
}

/**
 * Resolves completed (`status === 'success'`), valid HTTP(S) visual media linked to a workflow
 * via `workflow_media`, prioritizing `is_primary = true` first and then `preferredRoles` order.
 *
 * @param {string} workflowId
 * @param {Object} [options]
 * @param {string[]} [options.preferredRoles] - Ordered role priority (e.g. ["sheet", "detail", "reference"])
 * @param {string[]} [options.excludeRoles] - Roles to exclude
 * @param {Object|null} [options.workflowMediaRepository]
 * @param {Object|null} [options.mediaRepository]
 * @returns {Promise<Array<{ mediaId: string|null, id: string|null, url: string, role: string|null, isPrimary: boolean, status: string, width: number|null, height: number|null }>>}
 */
export async function getWorkflowVisualMedia(
    workflowId,
    {
        preferredRoles = ["sheet", "turnaround", "avatar", "detail", "reference", "output", "original"],
        excludeRoles = [],
        workflowMediaRepository = null,
        mediaRepository = null,
    } = {}
) {
    const hydrated = await loadHydratedWorkflowMedia(workflowId, {
        workflowMediaRepository,
        mediaRepository,
    });
    if (hydrated.length === 0) return [];

    const excludeSet = new Set((Array.isArray(excludeRoles) ? excludeRoles : []).map((r) => String(r).toLowerCase()));
    const rolePriority = new Map(
        (Array.isArray(preferredRoles) ? preferredRoles : []).map((r, idx) => [String(r).toLowerCase(), idx])
    );
    const defaultRank = rolePriority.size;

    const validItems = hydrated.filter((item) => {
        if (!isCompletedHttpMedia(item)) return false;
        const role = String(item.role || item.mediaRole || "").toLowerCase();
        if (role && excludeSet.has(role)) return false;
        return true;
    });

    validItems.sort((a, b) => {
        const aPrimary = a.is_primary || a.isPrimary ? 0 : 1;
        const bPrimary = b.is_primary || b.isPrimary ? 0 : 1;
        if (aPrimary !== bPrimary) return aPrimary - bPrimary;

        const aRole = String(a.role || a.mediaRole || "").toLowerCase();
        const bRole = String(b.role || b.mediaRole || "").toLowerCase();
        const aRank = rolePriority.has(aRole) ? rolePriority.get(aRole) : defaultRank;
        const bRank = rolePriority.has(bRole) ? rolePriority.get(bRole) : defaultRank;
        return aRank - bRank;
    });

    const seenUrls = new Set();
    const results = [];
    for (const item of validItems) {
        const dto = toWorkflowVisualDto(item);
        if (seenUrls.has(dto.url)) continue;
        seenUrls.add(dto.url);
        results.push(dto);
    }

    return results;
}

/**
 * Resolves the canonical single visual media for a workflow:
 *   1. The workflow's `is_primary = true` media if `status === 'success'` with valid HTTP(S) `url`.
 *   2. If primary is failed/saved/missing URL, falls back to its `generation_config.source_media_id`
 *      on the same workflow (if valid `success` and not excluded), otherwise the latest completed
 *      non-excluded media on that workflow.
 *
 * @param {string} workflowId
 * @param {Object} [options]
 * @param {string[]} [options.excludeRoles=["reference"]]
 * @param {Object|null} [options.workflowMediaRepository]
 * @param {Object|null} [options.mediaRepository]
 * @returns {Promise<{ mediaId: string|null, id: string|null, url: string, role: string|null, isPrimary: boolean, status: string, width: number|null, height: number|null }|null>}
 */
export async function getWorkflowPrimaryMedia(
    workflowId,
    {
        excludeRoles = ["reference"],
        workflowMediaRepository = null,
        mediaRepository = null,
    } = {}
) {
    const hydrated = await loadHydratedWorkflowMedia(workflowId, {
        workflowMediaRepository,
        mediaRepository,
    });
    if (hydrated.length === 0) return null;

    const excludeSet = new Set((Array.isArray(excludeRoles) ? excludeRoles : []).map((r) => String(r).toLowerCase()));
    const isEligible = (item) => {
        if (!isCompletedHttpMedia(item)) return false;
        const role = String(item.role || item.mediaRole || "").toLowerCase();
        return !(role && excludeSet.has(role));
    };

    const primary = hydrated.find((item) => item.is_primary === true || item.isPrimary === true);
    if (primary && isEligible(primary)) {
        return toWorkflowVisualDto(primary);
    }

    const refSourceId =
        (typeof primary?.parent_media_id === "string" && primary.parent_media_id.trim()
            ? primary.parent_media_id.trim()
            : null) ||
        (typeof primary?.parentMediaId === "string" && primary.parentMediaId.trim()
            ? primary.parentMediaId.trim()
            : null) ||
        (typeof primary?.generation_config?.source_media_id === "string" &&
        primary.generation_config.source_media_id.trim()
            ? primary.generation_config.source_media_id.trim()
            : null);
    if (refSourceId) {
        const directSource = hydrated.find(
            (item) => (item.id || item.media_id) === refSourceId && isEligible(item)
        );
        if (directSource) {
            return toWorkflowVisualDto(directSource);
        }
    }

    for (let i = hydrated.length - 1; i >= 0; i--) {
        if (isEligible(hydrated[i])) {
            return toWorkflowVisualDto(hydrated[i]);
        }
    }

    return null;
}

export const getAssetPrimaryMedia = getWorkflowPrimaryMedia;

/**
 * Deletes a media item from DB and unlinks its asset association.
 *
 * @param {Object} params
 * @param {string} params.mediaId
 * @param {string} [params.assetId]
 * @param {string} [params.workflowId]
 * @returns {Promise<{ deleted: boolean, mediaId: string }>}
 */
export async function deleteMedia({ mediaId, assetId = null, workflowId = null } = {}) {
    if (!mediaId) throw new MediaValidationError("mediaId is required for deleteMedia");
    const resolvedAssetId = assetId || workflowId || null;

    const repo = getMediaRepository();
    if (typeof repo?.findById === "function") {
        const record = await repo.findById(mediaId);
        if (isMediaInFlight(record)) {
            throw new MediaConflictError("Cannot delete media while it is still processing", {
                context: { mediaId, assetId: resolvedAssetId, workflowId: resolvedAssetId, status: record.status },
            });
        }
    }
    const result = await repo.deleteByIdAndWorkflow(mediaId, resolvedAssetId);
    if (result && typeof result === "object" && result.deleted === false) {
        return {
            deleted: false,
            preserved: true,
            mediaId,
            remainingLinks: Number(result.remainingLinks ?? result.remaining_links ?? 0),
        };
    }

    return { deleted: true, mediaId };
}

// ── Character Module Tools ────────────────────────────────────────────────────

export function configureCharacters(services = {}) {
    setCharacterServices(services);
}

const CHARACTER_VISUAL_ROLE_PRIORITY = Object.freeze([
    "sheet",
    "detail",
]);
const CHARACTER_SHEET_ROLES = new Set(["sheet"]);

function parseCharacterMediaTimestampMs(item) {
    const raw = item?.created_at || item?.character_media_created_at || item?.create_time || null;
    if (!raw) return -Infinity;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? -Infinity : ms;
}

async function resolveCharacterVisualMedia(characterId, { charMediaRepo, mediaRepository = null } = {}) {
    const repo = charMediaRepo || characterMediaRepository;
    if (!characterId || !repo || typeof repo.findByCharacter !== "function") {
        return [];
    }

    let rawRows = [];
    try {
        rawRows = (await repo.findByCharacter(characterId)) || [];
    } catch {
        return [];
    }

    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

    let activeMediaRepo = mediaRepository;
    const getMediaRepoSafe = () => {
        if (activeMediaRepo) return activeMediaRepo;
        try {
            activeMediaRepo = getMediaRepository();
        } catch {
            activeMediaRepo = null;
        }
        return activeMediaRepo;
    };

    const hydrated = [];
    for (let i = 0; i < rawRows.length; i++) {
        const item = rawRows[i];
        if (!item) continue;
        if (item.status !== undefined || item.url !== undefined) {
            hydrated.push({ item, index: i });
            continue;
        }
        const itemId = item.media_id || item.id;
        const mRepo = getMediaRepoSafe();
        if (itemId && typeof mRepo?.findById === "function") {
            const full = await mRepo.findById(itemId).catch(() => null);
            if (full) {
                hydrated.push({ item: { ...item, ...full, id: full.id || itemId }, index: i });
                continue;
            }
        }
        hydrated.push({ item, index: i });
    }

    const rolePriority = new Map(CHARACTER_VISUAL_ROLE_PRIORITY.map((r, idx) => [r, idx]));
    const defaultRank = rolePriority.size;

    const validEntries = hydrated.filter(({ item }) => isCompletedHttpMedia(item));
    validEntries.sort((a, b) => {
        const aRole = String(a.item.role || a.item.mediaRole || "").toLowerCase();
        const bRole = String(b.item.role || b.item.mediaRole || "").toLowerCase();
        const aRank = rolePriority.has(aRole) ? rolePriority.get(aRole) : defaultRank;
        const bRank = rolePriority.has(bRole) ? rolePriority.get(bRole) : defaultRank;
        if (aRank !== bRank) return aRank - bRank;

        if (aRole === "sheet" && bRole === "sheet") {
            const aTs = parseCharacterMediaTimestampMs(a.item);
            const bTs = parseCharacterMediaTimestampMs(b.item);
            if (aTs !== bTs) return bTs - aTs;
            return b.index - a.index;
        }

        return a.index - b.index;
    });

    const seenUrls = new Set();
    const results = [];
    for (const { item } of validEntries) {
        const url = item.url.trim();
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({
            mediaId: item.media_id || item.id || null,
            id: item.media_id || item.id || null,
            url,
            role: item.role || item.mediaRole || null,
            status: item.status,
        });
    }

    return results;
}

/**
 * Retrieves normalized prompt context (traits, description, visual references from `character_media`)
 * for a character.
 *
 * @param {object} input
 * @param {string} input.characterId - Target character UUID
 * @param {string} [input.userId] - Optional owner userId for access control assertion
 * @param {object} [input.characterMediaRepository] - Optional repository override (testing)
 * @param {object} [input.mediaRepository] - Optional repository override (testing)
 * @returns {Promise<{ id: string, characterId: string, workflowId: string|null, name: string, description: string, traits: object, referenceMediaUrls: string[], sheetImages: string[], detailImages: string[] }>}
 */
export async function getCharacterPromptContext({
    characterId,
    userId = null,
    characterMediaRepository: charMediaRepoOverride = null,
    mediaRepository = null,
} = {}) {
    if (!characterId) {
        throw new CharactersValidationError("characterId is required to retrieve prompt context", {
            field: "characterId",
        });
    }

    if (userId) {
        await identityTools.assertOwns("character", characterId, userId);
    }

    const char = await characterRepository.findByCharacterId(characterId);
    if (!char) {
        throw new CharactersNotFoundError(`Character "${characterId}" not found`, { characterId });
    }

    const resolvedId = char.id || characterId;
    const profile = char.profile && typeof char.profile === "object" ? char.profile : {};
    const traits = (char.traits && typeof char.traits === "object" ? char.traits : null)
        || (profile.traits && typeof profile.traits === "object" ? profile.traits : {});

    const visualMedia = await resolveCharacterVisualMedia(resolvedId, {
        charMediaRepo: charMediaRepoOverride || characterMediaRepository,
        mediaRepository,
    });

    const referenceMediaUrls = visualMedia.map((m) => m.url);
    const sheetImages = visualMedia
        .filter((m) => CHARACTER_SHEET_ROLES.has(String(m.role || "").toLowerCase()))
        .map((m) => m.url);
    const detailImages = visualMedia
        .filter((m) => !sheetImages.includes(m.url))
        .map((m) => m.url);

    return {
        id: resolvedId,
        characterId: resolvedId,
        workflowId: null,
        name: char.name || char.title || "",
        description: char.description || char.character_info || "",
        traits,
        referenceMediaUrls,
        sheetImages,
        detailImages,
    };
}

/**
 * Validates that a character exists and is accessible to the calling user.
 *
 * @param {object} input
 * @param {string} input.characterId
 * @param {string} [input.userId]
 * @returns {Promise<boolean>}
 */
export async function validateCharacterExists({ characterId, userId = null } = {}) {
    if (!characterId) {
        throw new CharactersValidationError("characterId is required for validation", {
            field: "characterId",
        });
    }

    const char = await characterRepository.findByCharacterId(characterId);
    if (!char) {
        throw new CharactersNotFoundError(`Character "${characterId}" not found`, { characterId });
    }

    if (userId) {
        await identityTools.assertOwns("character", characterId, userId);
    }

    return true;
}

// ── Elements Inter-System Tools Functions ─────────────────────────────────────

const ELEMENT_VISUAL_ROLE_PRIORITY = Object.freeze([
    "detail",
    "reference",
    "sheet",
    "output",
    "original",
]);

async function resolveElementVisualMedia(elementId, { elemMediaRepo, mediaRepository = null } = {}) {
    const repo = elemMediaRepo || elementMediaRepository;
    if (!elementId || !repo || typeof repo.findByElement !== "function") {
        return [];
    }

    let rawRows = [];
    try {
        rawRows = (await repo.findByElement(elementId)) || [];
    } catch {
        return [];
    }

    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

    let activeMediaRepo = mediaRepository;
    const getMediaRepoSafe = () => {
        if (activeMediaRepo) return activeMediaRepo;
        try {
            activeMediaRepo = getMediaRepository();
        } catch {
            activeMediaRepo = null;
        }
        return activeMediaRepo;
    };

    const hydrated = [];
    for (const item of rawRows) {
        if (!item) continue;
        if (item.status !== undefined || item.url !== undefined) {
            hydrated.push(item);
            continue;
        }
        const itemId = item.media_id || item.id;
        const mRepo = getMediaRepoSafe();
        if (itemId && typeof mRepo?.findById === "function") {
            const full = await mRepo.findById(itemId).catch(() => null);
            if (full) {
                hydrated.push({ ...item, ...full, id: full.id || itemId });
                continue;
            }
        }
        hydrated.push(item);
    }

    const rolePriority = new Map(ELEMENT_VISUAL_ROLE_PRIORITY.map((r, idx) => [r, idx]));
    const defaultRank = rolePriority.size;

    const validItems = hydrated.filter(isCompletedHttpMedia);
    validItems.sort((a, b) => {
        const aPrimary = a.is_primary === true || a.isPrimary === true ? 0 : 1;
        const bPrimary = b.is_primary === true || b.isPrimary === true ? 0 : 1;
        if (aPrimary !== bPrimary) return aPrimary - bPrimary;

        const aRole = String(a.role || a.mediaRole || "").toLowerCase();
        const bRole = String(b.role || b.mediaRole || "").toLowerCase();
        const aRank = rolePriority.has(aRole) ? rolePriority.get(aRole) : defaultRank;
        const bRank = rolePriority.has(bRole) ? rolePriority.get(bRole) : defaultRank;
        return aRank - bRank;
    });

    const seenUrls = new Set();
    const results = [];
    for (const item of validItems) {
        const url = item.url.trim();
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({
            mediaId: item.media_id || item.id || null,
            id: item.media_id || item.id || null,
            url,
            role: item.role || item.mediaRole || null,
            isPrimary: Boolean(item.is_primary === true || item.isPrimary === true),
            status: item.status,
        });
    }

    return results;
}

/**
 * Retrieves formatted element prompt context (traits, guidelines, visual reference URLs from `element_media`).
 *
 * @param {object} input
 * @param {string[]} input.elementIds - Array of element UUIDs
 * @param {string} [input.userId] - Optional caller user ID for ownership validation
 * @param {object} [input.elementMediaRepository] - Optional repository override (testing)
 * @param {object} [input.mediaRepository] - Optional repository override (testing)
 * @returns {Promise<{ elements: Array<{ id: string, elementId: string, workflowId: string|null, name: string, description: string, guidelines: string, referenceMediaUrls: string[] }>, referenceMediaUrls: string[] }>}
 */
export async function getElementPromptContext({
    elementIds = [],
    userId = null,
    elementMediaRepository: elemMediaRepoOverride = null,
    mediaRepository = null,
} = {}) {
    if (!Array.isArray(elementIds) || elementIds.length === 0) {
        return {
            elements: [],
            referenceMediaUrls: [],
        };
    }

    const elements = [];
    const allReferenceUrls = [];

    for (const elemId of elementIds) {
        if (!elemId) continue;

        if (userId) {
            await identityTools.assertOwns("element", elemId, userId);
        }

        const record = await elementRepository.resolveRecord(elemId);
        if (!record) {
            throw new ElementsNotFoundError(`Element "${elemId}" not found`, { elementId: elemId });
        }

        const visualMedia = await resolveElementVisualMedia(record.id, {
            elemMediaRepo: elemMediaRepoOverride || elementMediaRepository,
            mediaRepository,
        });

        const urls = visualMedia.map((m) => m.url);

        elements.push({
            id: record.id,
            elementId: record.id,
            workflowId: null,
            name: record.name || "",
            description: record.description || "",
            guidelines: record.guidelines || "",
            referenceMediaUrls: urls,
        });

        allReferenceUrls.push(...urls);
    }

    return {
        elements,
        referenceMediaUrls: [...new Set(allReferenceUrls)],
    };
}

/**
 * Validates that all given element IDs exist and belong to the user.
 *
 * @param {object} input
 * @param {string[]} input.elementIds
 * @param {string} [input.userId]
 * @returns {Promise<boolean>}
 */
export async function validateElementsExist({ elementIds = [], userId = null } = {}) {
    if (!Array.isArray(elementIds) || elementIds.length === 0) {
        throw new ElementsValidationError("elementIds must be a non-empty array", { field: "elementIds" });
    }

    for (const elemId of elementIds) {
        if (!elemId) {
            throw new ElementsValidationError("Invalid element ID in array", { field: "elementIds" });
        }

        if (userId) {
            await identityTools.assertOwns("element", elemId, userId);
        }

        const record = await elementRepository.resolveRecord(elemId);
        if (!record) {
            throw new ElementsNotFoundError(`Element "${elemId}" not found`, { elementId: elemId });
        }
    }

    return true;
}

// ── Sealed Public Surface Exports ─────────────────────────────────────────────

export {
    // Composition & Domain Service Exports
    MediaRepository,
    WorkflowRepository,
    WorkflowMediaRepository,
    AssetMediaRepository,
    MediaService,
    MediaWorkflowLifecycleService,
    MediaUploadService,
    AssetUploadService,
    CharacterRepository,
    CharacterMediaRepository,
    CharacterService,
    CharacterMediaService,
    ElementService,
    ElementMediaService,
    ElementAnalysisService,
    ElementRepository,
    ElementMediaRepository,
    WorkflowService,
    WorkflowMediaService,
    WorkflowAuthorizationService,

    // Asset & Character DTO / Media Guard Helpers
    toAssetDto,
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
    assertMediaUsable,
    assertAllowedMediaType,

    // Asset/Workflow-Media Lifecycle & Status Helpers
    createMediaInWorkflow,
    createGenerationPlaceholderAtomic,
    createAssetPlaceholderAtomic,
    appendMediaToWorkflow,
    appendMediaToAsset,
    MEDIA_WORKFLOW_STATUS,
    isMediaInFlight,
    hasInFlightMedia,
    areAllWorkflowMediaFailed,
    resolveMediaMetadata,
    isWorkflowReferenceQuotaError,

    // Domain Upload Policies
    ELEMENT_REFERENCE_UPLOAD_POLICY,
    ELEMENT_SHEET_UPLOAD_POLICY,
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,

    // Typed Error Hierarchy
    MediaError,
    MediaValidationError,
    MediaNotFoundError,
    MediaConflictError,
    MediaStorageError,
    MediaUploadError,
    MediaQuotaError,
    ValidationError,
    UploadError,
    QuotaError,
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
    ElementsError,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsConflictError,
    ElementsUnauthorizedError,
};
