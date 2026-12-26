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
import { assertWorkspaceOwns } from "../internal/ownership.js";
import { WorkspaceValidationError, WorkspaceNotFoundError } from "../internal/errors.js";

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
        "db" in services ||
        "mediaService" in services ||
        "mediaRepo" in services ||
        "storageService" in services ||
        "mediaUploadService" in services ||
        "resolveProjectId" in services ||
        "assertOwnsFn" in services
    ) {
        mediaTools.configureMedia(services);
    }
    if (
        "db" in services ||
        "assetService" in services ||
        "assetRepository" in services ||
        "assetMediaRepository" in services ||
        "resolveProjectId" in services
    ) {
        assetsTools.configureAssets(services);
    }
    if ("characterService" in services || "characterMediaService" in services) {
        charactersTools.configureCharacters(services);
    }
    if ("elementService" in services || "elementMediaService" in services) {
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

/**
 * High-level Workspace media persistence tool for flows and internal callers.
 *
 * Two strict modes:
 *   1. Update existing (`mediaId` provided): verifies `userId` owns `mediaId`, ignores
 *      `projectId`/`folderId`, accepts any existing media status, uploads `url` to
 *      Storage, and updates that exact `public.media` row with the permanent URL.
 *   2. Create new (`mediaId` omitted): requires an explicit owned `projectId` (no hidden
 *      default project), validates optional `folderId` within that project, atomically
 *      creates an Asset + Media record, uploads `url` to Storage, and marks it `success`
 *      (cleaning up & marking `failed` on any upload/commit error).
 *
 * @returns {Promise<{ mediaId: string, assetId: string|null, url: string, status: "completed" }>}
 */
export async function saveMedia({
    userId,
    url,
    projectId = null,
    folderId = null,
    mediaId = null,
    displayName = null,
    saveType = "workflow_output",
    metadata = {},
    uploadService = null,
    db = null,
} = {}) {
    const cleanUserId = typeof userId === "string" ? userId.trim() : "";
    if (!cleanUserId) {
        throw new WorkspaceValidationError("userId is required for saveMedia", { field: "userId" });
    }

    const cleanUrl = typeof url === "string" ? url.trim() : "";
    if (!cleanUrl) {
        throw new WorkspaceValidationError("url is required for saveMedia", { field: "url" });
    }

    const cleanMediaId = typeof mediaId === "string" && mediaId.trim() ? mediaId.trim() : null;
    const cleanProjectId = typeof projectId === "string" && projectId.trim() ? projectId.trim() : null;
    const cleanFolderId = typeof folderId === "string" && folderId.trim() ? folderId.trim() : null;
    const cleanDisplayName = typeof displayName === "string" && displayName.trim() ? displayName.trim() : null;
    const safeMeta = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};

    const mediaRepo = db?.media || mediaTools.getMediaRepository();
    const assetMediaRepo = db?.assetMedia || db?.workflowMedia || assetsTools.getAssetMediaRepository();

    if (cleanMediaId) {
        const ownedMedia = await assertWorkspaceOwns("media", cleanMediaId, cleanUserId);
        if (!ownedMedia || (ownedMedia.id && ownedMedia.id !== cleanMediaId)) {
            throw new WorkspaceNotFoundError(`Media "${cleanMediaId}" not found`, {
                resourceId: cleanMediaId,
                code: "media_not_found",
            });
        }

        const completed = await persistExternalMedia({
            mediaId: cleanMediaId,
            source: cleanUrl,
            userId: cleanUserId,
            saveType,
            metadata: safeMeta,
            uploadService,
            mediaRepository: mediaRepo,
            assetMediaRepository: assetMediaRepo,
            allowOverwrite: true,
        });

        let linkedAssetId = ownedMedia.asset_id || ownedMedia.workflow_id || null;
        if (!linkedAssetId && typeof assetMediaRepo?.findByMedia === "function") {
            const links = await assetMediaRepo.findByMedia(cleanMediaId).catch(() => []);
            const firstLink = Array.isArray(links) ? links[0] : null;
            linkedAssetId = firstLink?.asset_id || firstLink?.assetId || firstLink?.workflow_id || firstLink?.workflowId || null;
        }

        return {
            mediaId: completed.mediaId || cleanMediaId,
            assetId: linkedAssetId ?? null,
            url: completed.url,
            status: "completed",
        };
    }

    if (!cleanProjectId) {
        throw new WorkspaceValidationError("projectId is required when mediaId is not provided", {
            field: "projectId",
        });
    }

    await projectsTools.assertProjectAccess({ userId: cleanUserId, projectId: cleanProjectId });

    if (cleanFolderId) {
        await foldersTools.validateFolderUsable({
            folderId: cleanFolderId,
            userId: cleanUserId,
            projectId: cleanProjectId,
        });
    }

    const targetDb = db || {
        assets: assetsTools.getAssetRepository(),
        assetMedia: assetMediaRepo,
        media: mediaRepo,
    };

    const created = await assetsTools.createAssetPlaceholderAtomic(targetDb, {
        projectId: cleanProjectId,
        userId: cleanUserId,
        displayName: cleanDisplayName || "Generated Media",
        sourceType: "generation",
        folderId: cleanFolderId,
        stepId: "save_media",
        role: "output",
        ...(Object.keys(safeMeta).length > 0 ? { metadata: safeMeta } : {}),
    });

    try {
        const completed = await persistExternalMedia({
            mediaId: created.mediaId,
            assetId: created.assetId,
            source: cleanUrl,
            userId: cleanUserId,
            saveType,
            role: "output",
            stepId: "save_media",
            metadata: safeMeta,
            uploadService,
            mediaRepository: targetDb.media,
            assetMediaRepository: targetDb.assetMedia || targetDb.workflowMedia || assetMediaRepo,
        });

        return {
            mediaId: completed.mediaId || created.mediaId,
            assetId: created.assetId ?? null,
            url: completed.url,
            status: "completed",
        };
    } catch (err) {
        await markMediaFailed({
            mediaId: created.mediaId,
            errorCode: "SAVE_MEDIA_FAILED",
            errorMessage: err?.message || "Failed to save media",
            mediaRepository: targetDb.media,
        }).catch(() => {});
        throw err;
    }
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
