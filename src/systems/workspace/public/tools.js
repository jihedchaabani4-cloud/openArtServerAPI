/**
 * Unified Workspace System — Public Tools Gateway (#workspace/tools) (ADR-0019)
 *
 * Thin composition barrel over the 7 stratified peer modules:
 *   - Layer 0: `internal/media/tools.js`      (pure `public.media`, storage & ingestion)
 *   - Layer 1: `internal/projects/tools.js`   (projects & default project resolution)
 *   - Layer 2: `internal/folders/tools.js`    (hierarchical folders & tree queries)
 *   - Layer 2: `internal/characters/tools.js` (standalone characters & `character_media`)
 *   - Layer 2: `internal/elements/tools.js`   (standalone elements & `element_media`)
 *   - Layer 3: `internal/assets/tools.js`     (versioned assets & `asset_media`)
 *   - Layer 4: `internal/trash/tools.js`      (asset-only soft-delete trash lifecycle)
 *
 * Governed by Rules R10 (7-module DAG + root-aggregator seal) and R19 (closed outbound allowlist).
 */

import * as mediaTools from "../internal/media/tools.js";
import * as projectsTools from "../internal/projects/tools.js";
import * as foldersTools from "../internal/folders/tools.js";
import * as charactersTools from "../internal/characters/tools.js";
import * as elementsTools from "../internal/elements/tools.js";
import * as assetsTools from "../internal/assets/tools.js";
import * as trashTools from "../internal/trash/tools.js";

export { createWorkspaceSystem } from "../internal/bootstrap.js";
export { createWorkspaceOwnershipResolvers } from "../internal/ownershipResolvers.js";
export {
    configureWorkspaceOwnership,
    assertWorkspaceOwns,
    assertWorkspaceOwnsAny,
} from "../internal/ownership.js";
export { configureWorkspaceHttpAuth } from "../internal/httpAuth.js";

export function configureWorkspace(services = {}) {
    if (!services || typeof services !== "object") return;
    if ("projectService" in services || "projectRepo" in services) {
        projectsTools.configureProjects(services);
    }
    if ("folderService" in services || "folderRepo" in services) {
        foldersTools.configureFolders(services);
    }
    if ("trashService" in services) {
        trashTools.configureTrash(services);
    }
    if (
        "mediaService" in services ||
        "mediaRepo" in services ||
        "storageService" in services ||
        "mediaUploadService" in services
    ) {
        mediaTools.configureMedia(services);
    }
    if ("assetService" in services || "assetRepository" in services || "assetMediaRepository" in services) {
        assetsTools.configureAssets(services);
    }
    if ("characterService" in services || "characterMediaService" in services) {
        charactersTools.configureCharacters(services);
    }
    if ("elementService" in services || "elementMediaService" in services) {
        elementsTools.configureElements(services);
    }
}

export function configureMedia(services = {}) {
    mediaTools.configureMedia(services);
    assetsTools.configureAssets(services);
    if (services.elementService || services.elementMediaService) {
        elementsTools.configureElements(services);
    }
}

function createAssetLinkOnCompleted({
    assetId = null,
    workflowId = null,
    assetMediaRepository = null,
    workflowMediaRepository = null,
} = {}) {
    return async ({ mediaId, existingMedia, role, stepId }) => {
        const parentAssetId = assetId || workflowId || existingMedia?.asset_id || existingMedia?.workflow_id || null;
        if (!parentAssetId || !role) return;

        const assetMediaRepo = assetMediaRepository || workflowMediaRepository || assetsTools.getAssetMediaRepository();
        if (!assetMediaRepo || typeof assetMediaRepo.linkMedia !== "function") return;

        const alreadyLinked =
            typeof assetMediaRepo.isMediaLinkedToAsset === "function"
                ? await assetMediaRepo.isMediaLinkedToAsset({
                      assetId: parentAssetId,
                      mediaId,
                  })
                : false;

        if (!alreadyLinked) {
            await assetMediaRepo.linkMedia({
                assetId: parentAssetId,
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
                  const assetMediaRepo = assetsTools.getAssetMediaRepository();
                  await assetMediaRepo.linkMedia({
                      assetId: resolvedAssetId,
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
    assetMediaRepository = null,
    workflowMediaRepository = null,
    ...rest
} = {}) {
    return mediaTools.completeMedia({
        ...rest,
        onCompleted: createAssetLinkOnCompleted({ assetId, workflowId, assetMediaRepository, workflowMediaRepository }),
    });
}

export async function persistExternalMedia({
    assetId = null,
    workflowId = null,
    assetMediaRepository = null,
    workflowMediaRepository = null,
    ...rest
} = {}) {
    return mediaTools.persistExternalMedia({
        ...rest,
        onCompleted: createAssetLinkOnCompleted({ assetId, workflowId, assetMediaRepository, workflowMediaRepository }),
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

// ── Sealed Public Surface Re-exports ─────────────────────────────────────────

export {
    ProjectRepository,
    ProjectService,
    ensureDefaultProject,
    resolveProjectId,
    assertProjectAccess,
} from "../internal/projects/tools.js";

export {
    FolderRepository,
    FolderService,
    createFolderQueryPort,
    validateFolderUsable,
    getSubtreeFolderIds,
} from "../internal/folders/tools.js";

export {
    TrashService,
    moveItemToTrash,
} from "../internal/trash/tools.js";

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
    getAssetMediaRepository,
    createAsset,
    getAssetById,
    listProjectAssets,
    updateAsset,
    deleteAsset,
    setAssetPrimaryMedia,
    linkMediaToEntity,
    getAssetVisualMedia,
    getAssetPrimaryMedia,
    deleteMedia,
    AssetRepository,
    AssetMediaRepository,
    AssetService,
    AssetMediaService,
    AssetAuthorizationService,
    toAssetDto,
    assertMediaUsable,
    assertAllowedMediaType,
    createMediaInAsset,
    createAssetPlaceholderAtomic,
    appendMediaToAsset,
} from "../internal/assets/tools.js";

export {
    configureCharacters,
    createCharacter,
    getCharacterById,
    listProjectCharacters,
    updateCharacter,
    deleteCharacter,
    addCharacterMedia,
    removeCharacterMedia,
    setCharacterSheetMedia,
    createCharacterSheetPlaceholderAtomic,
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
    createElement,
    getElementById,
    listProjectElements,
    updateElement,
    deleteElement,
    addElementMedia,
    removeElementMedia,
    setElementCover,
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
    WorkspaceError,
    WorkspaceValidationError,
    WorkspaceNotFoundError,
    WorkspaceConflictError,
    WorkspaceUnauthorizedError,
    FolderError,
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
