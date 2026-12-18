import "dotenv/config";
import {
    configureBilling,
    createWalletService,
    createFailedOpsService,
    getCreditBalance,
} from "#billing/tools";
import { createLogger, envConfig } from "#shared";
import { redisConnection } from "#shared/redis";

const systemLogger = createLogger("system");

// ─── Repositories ───────────────────────────────────────────────────────────
import {
    ProjectRepository,
    FolderRepository,
    ProjectService,
    ProjectReadService,
    FolderService,
    TrashService,
    configureWorkspace,
    ensureDefaultProject,
    resolveProjectId,
} from "#workspace/tools";
import {
    GenerationRepository,
    GenerationService,
    GenerationRequestService,
    GenerationV1Service,
    WorkflowDispatchService,
    configureGeneration,
} from "#generation/tools";
import { configureWorkflowAdapters } from "#workflow-engine/tools";
import * as mediaTools from "#media/tools";
const {
    MediaRepository,
    AssetRepository,
    AssetMediaRepository,
    MediaService,
    MediaWorkflowLifecycleService,
    MediaUploadService,
    AssetUploadService,
    AssetService,
    CharacterRepository,
    CharacterMediaRepository,
    CharacterService,
    CharacterMediaService,
    ElementRepository,
    ElementMediaRepository,
    ElementService,
    ElementMediaService,
    ElementAnalysisService,
    getStorageService,
    configureMedia,
    configureAssets,
    configureCharacters,
    configureElements,
    getMediaById,
    getMediaUrls,
    getAssetPrimaryMedia,
    getCharacterPromptContext,
    getElementPromptContext,
    completeMedia,
    persistExternalMedia,
    markMediaFailed,
} = mediaTools;
import {
    configureOwnershipResolvers,
    configureIdentityHooks,
    assertOwns,
    assertOwnsAny,
} from "#identity/tools";

// ─── Services ────────────────────────────────────────────────────────────────
export const storageService = getStorageService();
const walletServiceKey = envConfig.supabaseServiceRoleKey || null;

/**
 * Evaluates whether current runtime is in production mode.
 * Any environment other than explicit "development" or "test" is treated as production (fail-safe).
 */
export function isProductionEnvironment() {
    const rawEnv = envConfig.getEnvVar("NODE_ENV") || "";
    const env = rawEnv.trim().toLowerCase();
    return env !== "development" && env !== "test";
}

/**
 * Enforce that production environments must never boot without wallet configuration.
 */
export function assertWalletConfiguredForEnvironment() {
    const isProd = isProductionEnvironment();
    const hasUrl = Boolean(envConfig.rawSupabaseUrl);
    const key = envConfig.supabaseServiceRoleKey;
    const hasKey = Boolean(key);

    if (isProd && (!hasUrl || !hasKey)) {
        const missing = [!hasUrl ? "SUPABASE_URL" : null, !hasKey ? "SUPABASE_SERVICE_ROLE_KEY/SUPABASE_KEY" : null]
            .filter(Boolean)
            .join(", ");
        throw new Error(
            `Fatal: WalletService is required in production mode (NODE_ENV=${envConfig.getEnvVar("NODE_ENV") || "unset"}). Missing: ${missing}`
        );
    }
}

/**
 * Enforce that production environments must never boot without a strong INTERNAL_SECRET (>= 32 chars).
 */
export function assertSecurityConfiguredForEnvironment() {
    const isProd = isProductionEnvironment();
    const secret = envConfig.internalSecret;

    if (isProd) {
        if (!secret || typeof secret !== "string" || secret.trim().length < 32) {
            throw new Error(
                `Fatal: INTERNAL_SECRET is required in production mode (NODE_ENV=${envConfig.getEnvVar("NODE_ENV") || "unset"}) and must be at least 32 characters long.`
            );
        }
    }
}

/**
 * Enforce that production environments must use Redis for rate limiting,
 * unless explicitly exempted for single-instance staging via ALLOW_IN_MEMORY_RATE_LIMIT=true.
 */
export function assertRateLimitConfiguredForEnvironment(logger = systemLogger) {
    const isProd = isProductionEnvironment();
    if (!isProd) return;

    const store = (envConfig.getEnvVar("RATE_LIMIT_STORE") || "").trim().toLowerCase();
    const allowMemory = envConfig.allowInMemoryRateLimit;

    if (store === "redis") {
        return;
    }

    if (allowMemory) {
        logger.warn(
            { event: "security.rate_limit_memory_warning" },
            "CRITICAL SECURITY WARNING: RATE_LIMIT_STORE is running in 'memory' mode in production. Rate limits will NOT be shared across instances! Allowed only via ALLOW_IN_MEMORY_RATE_LIMIT=true."
        );
        return;
    }

    throw new Error(
        `Fatal: RATE_LIMIT_STORE must be set to 'redis' in production mode (NODE_ENV=${envConfig.getEnvVar("NODE_ENV") || "unset"}), or set ALLOW_IN_MEMORY_RATE_LIMIT=true for single-instance staging.`
    );
}

assertWalletConfiguredForEnvironment();
assertSecurityConfiguredForEnvironment();
assertRateLimitConfiguredForEnvironment();

const _hasBillingConfig = Boolean(envConfig.rawSupabaseUrl && walletServiceKey);
export const walletService = _hasBillingConfig
    ? createWalletService()
    : null;

if (walletService) {
    configureBilling({ walletService });
    systemLogger.debug("WalletService initialized");
} else {
    systemLogger.warn("WalletService disabled: missing SUPABASE_URL or service key");
}

configureBilling({ redisConnection });

// ─── Failed Operations Service ────────────────────────────────────────────────
export const failedOpsService = _hasBillingConfig
    ? createFailedOpsService()
    : null;

if (failedOpsService) {
    systemLogger.debug("FailedOpsService initialized");
} else {
    systemLogger.warn("FailedOpsService disabled: missing Supabase config");
}

// ─── DB (decoupled entity & media repository map) ───────────────────────────
export const db = {
    projects:       new ProjectRepository(),
    assets:         new AssetRepository(),
    media:          new MediaRepository(),
    assetMedia:     new AssetMediaRepository(),
    characters:     new CharacterRepository(),
    characterMedia: new CharacterMediaRepository(),
    elements:       new ElementRepository(),
    elementMedia:   new ElementMediaRepository(),
    folders:        new FolderRepository(),
    generations:    new GenerationRepository(),
};
/**
 * Builds the inverted per-resource-type ownership resolvers wired at the composition root.
 * Keeps System 5 (Identity) completely decoupled from foreign repositories and table schemas.
 */
export function createOwnershipResolvers(targetDb) {
    const getDb = () => targetDb || {};

    const resolveAsset = async (id, userId) => {
        const d = getDb();
        const assetRepo = d.assets || d.workflows;
        const assetMediaRepo = d.assetMedia || d.workflowMedia;

        const isOwnedAsset = async (record) => {
            if (!record) return false;
            if (record.user_id && record.user_id === userId) return true;
            if (record.project_id && d.projects?.findByUser) {
                const matches = await d.projects.findByUser(userId, record.project_id).catch(() => []);
                if (matches?.length) return true;
            }
            return false;
        };

        let assetRecord = null;
        if (assetRepo?.findById) {
            assetRecord = await assetRepo.findById(id).catch(() => null);
        }
        if (!assetRecord && assetRepo?.getWorkflow) {
            assetRecord = await assetRepo.getWorkflow(id).catch(() => null);
        }
        if (assetRecord) {
            return (await isOwnedAsset(assetRecord)) ? assetRecord : null;
        }

        if (assetMediaRepo?.findByMedia && (assetRepo?.findById || assetRepo?.getWorkflow)) {
            const links = await assetMediaRepo.findByMedia(id).catch(() => []);
            for (const link of Array.isArray(links) ? links : []) {
                const linkedAssetId = link?.asset_id || link?.assetId || link?.workflow_id || link?.workflowId;
                if (!linkedAssetId) continue;
                const candidate =
                    (await assetRepo.findById?.(linkedAssetId).catch(() => null)) ||
                    (await assetRepo.getWorkflow?.(linkedAssetId).catch(() => null));
                if (await isOwnedAsset(candidate)) {
                    return candidate;
                }
            }
        }
        return null;
    };

    return {
        async project(id, userId) {
            const d = getDb();
            if (d.projects?.findByUser) {
                const matches = await d.projects.findByUser(userId, id);
                return matches?.[0] || null;
            }
            if (d.projects?.findById) {
                const record = await d.projects.findById(id);
                if (record && record.user_id === userId) return record;
            }
            return null;
        },

        async character(id, userId) {
            const d = getDb();
            let charRecord = null;
            if (d.characters?.findByCharacterId) {
                charRecord = await d.characters.findByCharacterId(id).catch(() => null);
            }
            if (!charRecord && d.characters?.findById) {
                charRecord = await d.characters.findById(id).catch(() => null);
            }

            if (charRecord) {
                if (charRecord.user_id && charRecord.user_id === userId) return charRecord;

                const projectId = charRecord.project_id;
                if (projectId && d.projects?.findByUser) {
                    const matches = await d.projects.findByUser(userId, projectId).catch(() => []);
                    if (matches?.length) return charRecord;
                }
            }
            return null;
        },

        async element(id, userId) {
            const d = getDb();
            let elemRecord = null;
            if (d.elements?.resolveRecord) {
                elemRecord = await d.elements.resolveRecord(id).catch(() => null);
            } else if (d.elements?.findById) {
                elemRecord = await d.elements.findById(id).catch(() => null);
            }

            if (elemRecord) {
                if (elemRecord.user_id && elemRecord.user_id === userId) return elemRecord;

                const projectId = elemRecord.project_id;
                if (projectId && d.projects?.findByUser) {
                    const matches = await d.projects.findByUser(userId, projectId).catch(() => []);
                    if (matches?.length) return elemRecord;
                }
            }
            return null;
        },

        asset: resolveAsset,

        workflow: resolveAsset,

        async media(id, userId) {
            const d = getDb();
            const assetRepo = d.assets || d.workflows;
            const assetMediaRepo = d.assetMedia || d.workflowMedia;
            let mediaRecord = null;
            if (d.media?.findById) {
                mediaRecord = await d.media.findById(id).catch(() => null);
            }
            if (!mediaRecord) {
                if (typeof assetMediaRepo?.findLatestByAsset === "function") {
                    mediaRecord = await assetMediaRepo.findLatestByAsset(id).catch(() => null);
                } else if (typeof assetMediaRepo?.findMediaByIdOrAsset === "function") {
                    mediaRecord = await assetMediaRepo.findMediaByIdOrAsset(id, d.media).catch(() => null);
                } else if (typeof assetMediaRepo?.findLatestByWorkflow === "function") {
                    mediaRecord = await assetMediaRepo.findLatestByWorkflow(id).catch(() => null);
                } else if (typeof assetMediaRepo?.findMediaByIdOrWorkflow === "function") {
                    mediaRecord = await assetMediaRepo.findMediaByIdOrWorkflow(id, d.media).catch(() => null);
                }
            }

            if (mediaRecord) {
                if (mediaRecord.user_id && mediaRecord.user_id === userId) return mediaRecord;
                if (mediaRecord.project_id && d.projects?.findByUser) {
                    const matches = await d.projects.findByUser(userId, mediaRecord.project_id).catch(() => []);
                    if (matches?.length) return mediaRecord;
                }

                const targetMediaId = mediaRecord.id || id;

                // 1. Check ALL asset_media links
                if (assetMediaRepo?.findByMedia && (assetRepo?.findById || assetRepo?.getWorkflow)) {
                    const assetLinks = await assetMediaRepo.findByMedia(targetMediaId).catch(() => []);
                    for (const link of Array.isArray(assetLinks) ? assetLinks : []) {
                        const linkedAssetId = link?.asset_id || link?.assetId || link?.workflow_id || link?.workflowId;
                        if (!linkedAssetId) continue;
                        const parentAsset =
                            (await assetRepo.findById?.(linkedAssetId).catch(() => null)) ||
                            (await assetRepo.getWorkflow?.(linkedAssetId).catch(() => null));
                        if (!parentAsset) continue;
                        if (parentAsset.user_id && parentAsset.user_id === userId) return mediaRecord;
                        if (parentAsset.project_id && d.projects?.findByUser) {
                            const matches = await d.projects.findByUser(userId, parentAsset.project_id).catch(() => []);
                            if (matches?.length) return mediaRecord;
                        }
                    }
                }

                // 2. Check ALL character_media links
                if (d.characterMedia?.findByMedia && (d.characters?.findByCharacterId || d.characters?.findById)) {
                    const charLinks = await d.characterMedia.findByMedia(targetMediaId).catch(() => []);
                    for (const link of Array.isArray(charLinks) ? charLinks : []) {
                        const linkedCharId = link?.character_id || link?.characterId;
                        if (!linkedCharId) continue;
                        const parentChar =
                            (await d.characters.findByCharacterId?.(linkedCharId).catch(() => null)) ||
                            (await d.characters.findById?.(linkedCharId).catch(() => null));
                        if (!parentChar) continue;
                        if (parentChar.user_id && parentChar.user_id === userId) return mediaRecord;
                        if (parentChar.project_id && d.projects?.findByUser) {
                            const matches = await d.projects.findByUser(userId, parentChar.project_id).catch(() => []);
                            if (matches?.length) return mediaRecord;
                        }
                    }
                }

                // 3. Check ALL element_media links
                if (d.elementMedia?.findByMedia && (d.elements?.resolveRecord || d.elements?.findById)) {
                    const elemLinks = await d.elementMedia.findByMedia(targetMediaId).catch(() => []);
                    for (const link of Array.isArray(elemLinks) ? elemLinks : []) {
                        const linkedElemId = link?.element_id || link?.elementId;
                        if (!linkedElemId) continue;
                        const parentElem =
                            (await d.elements.resolveRecord?.(linkedElemId).catch(() => null)) ||
                            (await d.elements.findById?.(linkedElemId).catch(() => null));
                        if (!parentElem) continue;
                        if (parentElem.user_id && parentElem.user_id === userId) return mediaRecord;
                        if (parentElem.project_id && d.projects?.findByUser) {
                            const matches = await d.projects.findByUser(userId, parentElem.project_id).catch(() => []);
                            if (matches?.length) return mediaRecord;
                        }
                    }
                }
            }
            return null;
        },

        async collection_item(id, userId, { assertOwns }) {
            const d = getDb();
            let item = null;
            if (d.collection_items?.findById) {
                item = await d.collection_items.findById(id).catch(() => null);
            } else if (d.collection_items?.findByIdAndUser) {
                item = await d.collection_items.findByIdAndUser(id, userId).catch(() => null);
            }

            if (item) {
                if (item.user_id && item.user_id === userId) return item;

                const projectId = item.project_id;
                if (projectId && d.projects?.findByUser) {
                    const matches = await d.projects.findByUser(userId, projectId).catch(() => []);
                    if (matches?.length) return item;
                }

                if (item.media?.project?.user_id && item.media.project.user_id === userId) {
                    return item;
                }

                if (item.media_id) {
                    try {
                        const ownedMedia = await assertOwns("media", item.media_id, userId);
                        if (ownedMedia) return item;
                    } catch {
                        // Fail closed
                    }
                }
            }
            return null;
        },

        async folder(id, userId) {
            const d = getDb();
            if (d.folders?.findOwned) {
                const folder = await d.folders.findOwned(id, userId).catch(() => null);
                if (folder) {
                    if (folder.project_id && d.projects?.findByUser) {
                        const matches = await d.projects.findByUser(userId, folder.project_id).catch(() => []);
                        if (matches?.length) return folder;
                    } else {
                        return folder;
                    }
                }
            }
            return null;
        },

        async generation(id, userId) {
            const d = getDb();
            if (d.generations?.findOwnedById) {
                return d.generations.findOwnedById(id, userId).catch(() => null);
            }
            if (d.generations?.findById) {
                const record = await d.generations.findById(id).catch(() => null);
                if (record && record.user_id === userId) return record;
            }
            return null;
        },
    };
}

const resolveProjectIdHook = (params) => resolveProjectId(params);

configureOwnershipResolvers(createOwnershipResolvers(db));
configureIdentityHooks({
    ensureWallet: (userId) => walletService?.ensureWallet?.(userId),
    ensureDefaultProject: (userId) => ensureDefaultProject(userId),
    getCreditBalance,
});

export const mediaWorkflowLifecycleService = new MediaWorkflowLifecycleService({ db });
configureBilling({ lifecycleService: mediaWorkflowLifecycleService });

// ─── Standalone Workflow Engine Adapters & Generation Dispatcher ─────────────
export const workflowAdapters = Object.freeze({
    getCharacterPromptContext,
    getElementPromptContext,
    getMediaById,
    getMediaUrls,
    getAssetPrimaryMedia,
    completeMedia,
    persistExternalMedia,
    assertOwns,
    assertOwnsAny,
});
configureWorkflowAdapters(workflowAdapters);

export const workflowDispatcher = new WorkflowDispatchService();


// ─── Domain & Platform Services ──────────────────────────────────────────────
export const mediaUploadService = new MediaUploadService({ storageService });

export const folderService = new FolderService({
    folderRepo: db.folders,
    projectRepo: db.projects,
    assetRepo: db.assets,
    mediaRepo: db.media,
    assetMediaRepo: db.assetMedia,
});
export const assetService = new AssetService({
    db,
    storageService,
    folderService,
    mediaUploadService,
    resolveProjectId: resolveProjectIdHook,
});
folderService.setAssetService(assetService);
export const assetMediaService = assetService.mediaService;
export const mediaService = new MediaService({
    db,
    storageService,
    mediaUploadService,
    resolveProjectId: resolveProjectIdHook,
});

export const assetUploadService = new AssetUploadService({
    db,
    mediaUploadService,
    assetMediaService,
    authService: assetService.authService,
    mediaService,
    folderService,
    resolveProjectId: resolveProjectIdHook,
});

export const characterMediaService = new CharacterMediaService({
    db,
    storageService,
    mediaUploadService,
});

export const characterService = new CharacterService({
    db,
    storageService,
    workflowDispatcher,
    mediaService: characterMediaService,
    resolveProjectId: resolveProjectIdHook,
});

export const elementMediaService = new ElementMediaService({
    db,
    storageService,
    mediaUploadService,
});

export const elementService = new ElementService({
    db,
    storageService,
    mediaService: elementMediaService,
    resolveProjectId: resolveProjectIdHook,
    analysisService: new ElementAnalysisService({
        elementRepo: db.elements,
        elementMediaRepo: db.elementMedia,
        mediaRepo: db.media,
    }),
});
configureElements({ elementService, elementMediaService });

export const trashService = new TrashService({
    db,
    assetService,
    elementService,
    characterService,
});
folderService.setPermanentDeleteWorkflow(({ assetId, workflowId, userId, req = null }) =>
    trashService.permanentlyDeleteByWorkflowOwner({ workflowId: assetId || workflowId, userId, req })
);

export const projectReadService = new ProjectReadService({ db, folderService });
export const projectService = new ProjectService({
    projectRepo: db.projects,
    mediaRepo: db.media,
    folderRepo: db.folders,
});
export const generationService = new GenerationService({ db });
export const generationRequestService = new GenerationRequestService({ db, workflowDispatcher, folderService });
export const generationV1Service = new GenerationV1Service({
    db,
    generationRepo: db.generations,
    workflowDispatcher,
    folderService,
    resolveProjectId: resolveProjectIdHook,
    failedOpsService,
});
configureCharacters({ characterService, characterMediaService });
configureAssets({
    db,
    assetUploadService,
    assetService,
    trashService,
    projectReadService,
    resolveProjectId: resolveProjectIdHook,
});
configureMedia({
    db,
    assetUploadService,
    assetService,
    trashService,
    projectReadService,
    storageService,
    mediaUploadService,
    mediaService,
    resolveProjectId: resolveProjectIdHook,
});
configureWorkspace({ trashService, projectService, folderService, projectReadService });
configureGeneration({
    generationService,
    generationRequestService,
    generationV1Service,
    generationRepo: db.generations,
    assetService,
    projectReadService,
    characterService,
    elementService,
    trashService,
    workflowDispatcher,
    failedOpsService,
    resolveProjectId: resolveProjectIdHook,
    markMediaFailed,
    workflowAdapters,
    db,
});
