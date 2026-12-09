/**
 * System 4: Media & Storage — Public Tools Gateway (Rule 1, Rule 8)
 *
 * Thin composition barrel over the 4 isolated media peer modules:
 *   - `internal/media/tools.js` (pure `public.media`, storage & upload primitives)
 *   - `internal/assets/tools.js` (asset containers & `asset_media` lifecycle)
 *   - `internal/characters/tools.js` (standalone characters & `character_media`)
 *   - `internal/elements/tools.js` (standalone elements & `element_media`)
 */

import * as mediaTools from "../internal/media/tools.js";
import * as assetsTools from "../internal/assets/tools.js";
import * as elementsTools from "../internal/elements/tools.js";

export function configureMedia(services = {}) {
    mediaTools.configureMedia(services);
    assetsTools.configureAssets(services);
    if (services.elementService || services.elementMediaService) {
        elementsTools.configureElements(services);
    }
}

function createAssetLinkOnCompleted({ assetId = null, workflowId = null, workflowMediaRepository = null } = {}) {
    return async ({ mediaId, existingMedia, role, stepId }) => {
        const parentAssetId = assetId || workflowId || existingMedia?.asset_id || existingMedia?.workflow_id || null;
        if (!parentAssetId || !role) return;

        const wfRepo = workflowMediaRepository || assetsTools.getWorkflowMediaRepository();
        if (!wfRepo || typeof wfRepo.linkMedia !== "function") return;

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
    };
}

export async function createPendingMedia({
    assetId = null,
    workflowId = null,
    role = "output",
    stepId = "upload",
    ...rest
} = {}) {
    const resolvedAssetId = assetId || workflowId || null;
    return mediaTools.createPendingMedia({
        ...rest,
        stepId,
        onCreated: resolvedAssetId
            ? async ({ mediaId }) => {
                  const wfMediaRepo = assetsTools.getWorkflowMediaRepository();
                  await wfMediaRepo.linkMedia({
                      assetId: resolvedAssetId,
                      workflowId: resolvedAssetId,
                      mediaId,
                      role,
                      stepId,
                  });
              }
            : null,
    });
}

export async function completeMedia({
    assetId = null,
    workflowId = null,
    workflowMediaRepository = null,
    ...rest
} = {}) {
    return mediaTools.completeMedia({
        ...rest,
        onCompleted: createAssetLinkOnCompleted({ assetId, workflowId, workflowMediaRepository }),
    });
}

export async function persistExternalMedia({
    assetId = null,
    workflowId = null,
    workflowMediaRepository = null,
    ...rest
} = {}) {
    return mediaTools.persistExternalMedia({
        ...rest,
        onCompleted: createAssetLinkOnCompleted({ assetId, workflowId, workflowMediaRepository }),
    });
}

export async function markMediaFailed(firstArg = {}, secondArg, thirdArg) {
    if (secondArg !== undefined || thirdArg !== undefined) {
        const db = firstArg;
        const legacyMediaId = secondArg;
        const message =
            thirdArg && typeof thirdArg.getDisplayMessage === "function"
                ? thirdArg.getDisplayMessage()
                : typeof thirdArg === "string"
                    ? thirdArg
                    : "sorry famam mouchkla 7awel a fuie momment";

        if (db?.media && legacyMediaId) {
            if (typeof db.media.findById === "function") {
                const existing = await db.media.findById(legacyMediaId).catch(() => null);
                if (existing?.status === mediaTools.MEDIA_WORKFLOW_STATUS.SUCCESS) {
                    return existing;
                }
            }
            if (typeof db.media.failMediaIfNotSuccess === "function") {
                return db.media.failMediaIfNotSuccess(legacyMediaId, message).catch(() => null);
            }
            if (typeof db.media.updateFields === "function") {
                return db.media.updateFields(legacyMediaId, { status: "failed", error_message: message }).catch(() => null);
            }
        }
        return null;
    }

    return mediaTools.markMediaFailed(firstArg);
}

// ── Sealed Public Surface Re-exports ──────────────────────────────────────────

export {
    getMediaRepository,
    getStorageService,
    getMediaUrls,
    getMediaById,
    MediaRepository,
    MediaService,
    MediaWorkflowLifecycleService,
    MediaUploadService,
    MEDIA_WORKFLOW_STATUS,
    isMediaInFlight,
    hasInFlightMedia,
    areAllWorkflowMediaFailed,
    resolveMediaMetadata,
} from "../internal/media/tools.js";

export {
    configureAssets,
    getWorkflowMediaRepository,
    linkMediaToEntity,
    getWorkflowVisualMedia,
    getWorkflowPrimaryMedia,
    getAssetPrimaryMedia,
    deleteMedia,
    WorkflowRepository,
    WorkflowMediaRepository,
    AssetMediaRepository,
    AssetUploadService,
    WorkflowService,
    WorkflowMediaService,
    WorkflowAuthorizationService,
    toAssetDto,
    assertMediaUsable,
    assertAllowedMediaType,
    createMediaInWorkflow,
    createGenerationPlaceholderAtomic,
    createAssetPlaceholderAtomic,
    appendMediaToWorkflow,
    appendMediaToAsset,
} from "../internal/assets/tools.js";

export {
    configureCharacters,
    getCharacterPromptContext,
    validateCharacterExists,
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
    CharacterRepository,
    CharacterMediaRepository,
    CharacterService,
    CharacterMediaService,
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
} from "../internal/characters/tools.js";

export {
    configureElements,
    getElementPromptContext,
    validateElementsExist,
    ELEMENT_REFERENCE_UPLOAD_POLICY,
    formatElementMediaItem,
    resolveElementCoverMedia,
    ElementRepository,
    ElementMediaRepository,
    ElementService,
    ElementMediaService,
    ElementAnalysisService,
    ElementsError,
    ElementsValidationError,
    ElementsNotFoundError,
    ElementsConflictError,
    ElementsUnauthorizedError,
} from "../internal/elements/tools.js";

export {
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
