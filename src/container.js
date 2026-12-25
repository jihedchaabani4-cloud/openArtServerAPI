import "dotenv/config";
import { createLogger, envConfig } from "#shared";

const systemLogger = createLogger("system");

// ─── System Public Gateways (Rules R10, R15, R19; ADR-0018/0019) ─────────────
import {
    createWorkspaceSystem,
    createWorkspaceOwnershipResolvers,
    ensureDefaultProject,
    resolveProjectId,
    getMediaById,
    getMediaUrls,
    getAssetPrimaryMedia,
    getCharacterPromptContext,
    getElementPromptContext,
    completeMedia,
    persistExternalMedia,
    markMediaFailed,
} from "#workspace/tools";
import {
    GenerationRepository,
    GenerationV1Service,
    WorkflowDispatchService,
    configureGeneration,
} from "#generation/tools";
import { configureWorkflowAdapters } from "#workflow-engine/tools";
import { createFlowEngineSystem } from "#flow-engine/tools";
import { runModel, validateModelInputs, getCatalog } from "#models/tools";
import {
    requireAuth,
    rateLimit,
    configureOwnershipResolvers,
    configureIdentityHooks,
    assertOwns,
    assertOwnsAny,
} from "#identity/tools";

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

assertSecurityConfiguredForEnvironment();
assertRateLimitConfiguredForEnvironment();

// ─── Unified Standalone-Portable Workspace System (ADR-0019) ─────────────────
const workspace = createWorkspaceSystem({
    auth: {
        requireAuth,
        rateLimit,
        assertOwns,
        assertOwnsAny,
    },
    runModel,
});

// ─── DB (repository composition map: Workspace repos + GenerationRepository) ──
export const db = {
    ...workspace.db,
    generations: new GenerationRepository(),
};

/**
 * Builds the inverted per-resource-type ownership resolvers wired at the composition root.
 * Keeps System 5 (Identity) completely decoupled from foreign repositories and table schemas.
 */
export function createOwnershipResolvers(targetDb) {
    const getDb = () => targetDb || {};
    return {
        ...createWorkspaceOwnershipResolvers(targetDb),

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
    ensureDefaultProject: (userId) => ensureDefaultProject(userId),
});

// ─── Re-exported Workspace Handles ───────────────────────────────────────────
export const storageService = workspace.storageService;
export const mediaUploadService = workspace.mediaUploadService;
export const mediaWorkflowLifecycleService = workspace.mediaWorkflowLifecycleService;
export const projectService = workspace.projectService;
export const folderService = workspace.folderService;
export const trashService = workspace.trashService;
export const assetService = workspace.assetService;
export const assetMediaService = workspace.assetMediaService;
export const mediaService = workspace.mediaService;
export const characterService = workspace.characterService;
export const characterMediaService = workspace.characterMediaService;
export const elementService = workspace.elementService;
export const elementMediaService = workspace.elementMediaService;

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

export const generationV1Service = new GenerationV1Service({
    db,
    generationRepo: db.generations,
    workflowDispatcher,
    folderService,
    resolveProjectId: resolveProjectIdHook,
});

configureGeneration({
    generationV1Service,
    generationRepo: db.generations,
    workflowDispatcher,
    resolveProjectId: resolveProjectIdHook,
    markMediaFailed,
    sweepStalePlaceholders: () => mediaWorkflowLifecycleService.sweepStalePlaceholders(),
    workflowAdapters,
    db,
});

// ─── Flow Engine Default Runtime Binding (ADR-0021 / ADR-0022) ───────────────
export const flowEngine = createFlowEngineSystem({
    models: { runModel, validateModelInputs, getCatalog },
    bindDefault: true,
});
