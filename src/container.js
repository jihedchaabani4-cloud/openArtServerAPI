import "dotenv/config";
import { createLogger, envConfig } from "#shared";

const systemLogger = createLogger("system");

// ─── System Public Gateways (Rules R10, R15, R19, R21; ADR-0018/0019/0021) ──
import {
    createWorkspaceSystem,
    createWorkspaceOwnershipResolvers,
    ensureDefaultProject,
    saveMedia,
    assertWorkspaceOwns,
    getCharacterPromptContext,
    getElementPromptContext,
    getMediaById,
    getAssetPrimaryMedia,
} from "#workspace/tools";
import { createFlowEngineSystem } from "#flow-engine/tools";
import { runModel, validateModelInputs, getCatalog, getModelSchema } from "#models/tools";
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

// ─── DB (Workspace repository composition map) ───────────────────────────────
export const db = {
    ...workspace.db,
};

/**
 * Builds the inverted per-resource-type ownership resolvers wired at the composition root.
 * Keeps Identity completely decoupled from foreign repositories and table schemas.
 */
export function createOwnershipResolvers(targetDb) {
    return {
        ...createWorkspaceOwnershipResolvers(targetDb),
    };
}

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

// ─── Flow Engine Default Runtime Binding (ADR-0021 / ADR-0022) ───────────────
export const flowEngine = createFlowEngineSystem({
    models: { runModel, validateModelInputs, getCatalog, getModelSchema },
    workspace: {
        saveMedia,
        assertWorkspaceOwns,
        getCharacterPromptContext,
        getElementPromptContext,
        getMediaById,
        getAssetPrimaryMedia,
    },
    bindDefault: true,
});
