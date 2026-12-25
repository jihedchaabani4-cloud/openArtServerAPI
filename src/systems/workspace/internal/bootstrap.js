/**
 * Workspace System Bootstrapper (`internal/bootstrap.js`)
 *
 * Root aggregator (Rule R10): imports ONLY `internal/<mod>/tools.js` and leaf root ports
 * (`./ownership.js`, `./ownershipResolvers.js`, `./httpAuth.js`, `./errors.js`).
 *
 * Encapsulates wiring of all 7 stratified workspace peer modules (`media`, `projects`,
 * `folders`, `characters`, `elements`, `assets`, `trash`) behind one portable factory
 * `createWorkspaceSystem({ auth, runModel, storageService, db })` with ZERO
 * static imports from `#identity/tools`, `#models/tools`, `#shared/redis`, or peer systems (Rule R19).
 */

import * as mediaTools from "./media/tools.js";
import * as projectsTools from "./projects/tools.js";
import * as foldersTools from "./folders/tools.js";
import * as charactersTools from "./characters/tools.js";
import * as elementsTools from "./elements/tools.js";
import * as assetsTools from "./assets/tools.js";
import * as trashTools from "./trash/tools.js";
import { configureWorkspaceOwnership } from "./ownership.js";
import { createWorkspaceOwnershipResolvers } from "./ownershipResolvers.js";
import { configureWorkspaceHttpAuth } from "./httpAuth.js";

/**
 * Wires all 7 peer modules of the standalone-portable Workspace system.
 *
 * @param {object} [options]
 * @param {{ requireAuth: Function, rateLimit?: Function|null, assertOwns?: Function|null, assertOwnsAny?: Function|null }|null} [options.auth=null]
 *   Host auth/rateLimit/ownership adapter. When `auth.assertOwns` is omitted, falls back
 *   automatically to Workspace's built-in ownership resolver map.
 * @param {Function|null} [options.runModel=null]
 *   Optional unified model executor (`#models/tools` `runModel`) for `POST /v1/elements/:id/analyze` (fails closed `501` when omitted).
 * @param {Function|null} [options.executeVisionLLM=null]
 *   Optional standalone host alias for `runModel`.
 * @param {object|null} [options.storageService=null]
 *   Optional StorageService override (defaults to `getStorageService()`).
 * @param {object|null} [options.db=null]
 *   Optional repository overrides (`{ projects, folders, media, assets, assetMedia, characters, characterMedia, elements, elementMedia }`).
 * @param {boolean} [options.configureSingletons=true]
 *   Whether to bind the module-level HTTP controller singletons and auth port.
 */
export function createWorkspaceSystem({
    auth = null,
    runModel = null,
    executeVisionLLM = null,
    storageService: storageOverride = null,
    db: dbOverrides = null,
    configureSingletons = true,
} = {}) {
    const db = {
        projects: dbOverrides?.projects || new projectsTools.ProjectRepository(),
        folders: dbOverrides?.folders || new foldersTools.FolderRepository(),
        media: dbOverrides?.media || new mediaTools.MediaRepository(),
        assets: dbOverrides?.assets || new assetsTools.AssetRepository(),
        assetMedia: dbOverrides?.assetMedia || new assetsTools.AssetMediaRepository(),
        characters: dbOverrides?.characters || new charactersTools.CharacterRepository(),
        characterMedia: dbOverrides?.characterMedia || new charactersTools.CharacterMediaRepository(),
        elements: dbOverrides?.elements || new elementsTools.ElementRepository(),
        elementMedia: dbOverrides?.elementMedia || new elementsTools.ElementMediaRepository(),
    };

    const storageService = storageOverride || mediaTools.getStorageService();
    const mediaUploadService = new mediaTools.MediaUploadService({ storageService });
    const folderQueryPort = foldersTools.createFolderQueryPort({ folderRepo: db.folders });

    const projectService = new projectsTools.ProjectService({
        projectRepo: db.projects,
        mediaRepo: db.media,
        folderRepo: db.folders,
    });

    const resolveProjectId = (params) => projectService.resolveProjectId(params);

    const mediaWorkflowLifecycleService = new mediaTools.MediaWorkflowLifecycleService({ db });

    const assetService = new assetsTools.AssetService({
        db,
        storageService,
        folderService: folderQueryPort,
        mediaUploadService,
        resolveProjectId,
    });
    const assetMediaService = assetService.mediaService;

    const mediaService = new mediaTools.MediaService({
        db,
        storageService,
        mediaUploadService,
        resolveProjectId,
    });

    const characterMediaService = new charactersTools.CharacterMediaService({
        db,
        storageService,
        mediaUploadService,
    });
    const characterService = new charactersTools.CharacterService({
        db,
        storageService,
        mediaService: characterMediaService,
        resolveProjectId,
    });

    const elementMediaService = new elementsTools.ElementMediaService({
        db,
        storageService,
        mediaUploadService,
    });
    const elementAnalysisService = new elementsTools.ElementAnalysisService({
        elementRepo: db.elements,
        elementMediaRepo: db.elementMedia,
        mediaRepo: db.media,
        runModel: runModel || executeVisionLLM,
    });
    const elementService = new elementsTools.ElementService({
        db,
        storageService,
        mediaService: elementMediaService,
        resolveProjectId,
        analysisService: elementAnalysisService,
    });

    const trashService = new trashTools.TrashService({
        db,
        assetService,
    });

    const folderService = new foldersTools.FolderService({
        folderRepo: db.folders,
        projectRepo: db.projects,
        assetRepo: db.assets,
        assetService,
        mediaRepo: db.media,
        assetMediaRepo: db.assetMedia,
        permanentDeleteWorkflow: ({ assetId, workflowId, userId, req = null }) =>
            trashService.permanentlyDeleteByWorkflowOwner({
                workflowId: assetId || workflowId,
                userId,
                req,
            }),
    });

    const ownershipResolvers = createWorkspaceOwnershipResolvers(db);

    if (configureSingletons) {
        projectsTools.configureProjects({ projectService, projectRepo: db.projects });
        foldersTools.configureFolders({ folderService, folderRepo: db.folders });
        trashTools.configureTrash({ trashService });
        mediaTools.configureMedia({
            db,
            storageService,
            mediaUploadService,
            mediaService,
            resolveProjectId,
        });
        assetsTools.configureAssets({
            db,
            assetService,
            resolveProjectId,
        });
        charactersTools.configureCharacters({ characterService, characterMediaService });
        elementsTools.configureElements({ elementService, elementMediaService });

        configureWorkspaceOwnership({
            resolvers: ownershipResolvers,
            assertOwns: auth?.assertOwns ?? null,
            assertOwnsAny: auth?.assertOwnsAny ?? null,
        });

        if (auth && typeof auth.requireAuth === "function") {
            configureWorkspaceHttpAuth({
                requireAuth: auth.requireAuth,
                rateLimit: auth.rateLimit ?? null,
            });
        }
    }

    return {
        db,
        storageService,
        mediaUploadService,
        folderQueryPort,
        projectService,
        folderService,
        trashService,
        assetService,
        assetMediaService,
        mediaService,
        mediaWorkflowLifecycleService,
        characterService,
        characterMediaService,
        elementService,
        elementMediaService,
        elementAnalysisService,
        ownershipResolvers,
        resolveProjectId,
    };
}
