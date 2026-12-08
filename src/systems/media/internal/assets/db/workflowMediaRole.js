export const ASSET_MEDIA_ROLES = Object.freeze([
    "original",
    "output",
    "edit",
]);

export const WORKFLOW_MEDIA_ROLES = ASSET_MEDIA_ROLES;

const ROLE_SET = new Set(ASSET_MEDIA_ROLES);

export function normalizeAssetMediaRole(role) {
    const normalized = String(role || "").trim().toLowerCase();
    return ROLE_SET.has(normalized) ? normalized : null;
}

export const normalizeWorkflowMediaRole = normalizeAssetMediaRole;

export function inferAssetMediaRole({
    role,
    stepId,
    step_id,
    sourceType,
    source_type,
    workflowType,
    workflow_type,
} = {}) {
    const explicitRole = normalizeAssetMediaRole(role);
    if (explicitRole) return explicitRole;

    const normalizedStep = String(stepId || step_id || "").trim();
    const normalizedStepLower = normalizedStep.toLowerCase();
    const normalizedType = String(sourceType || source_type || workflowType || workflow_type || "").trim().toLowerCase();

    if (normalizedStepLower === "upload") return "original";
    if (
        normalizedStepLower === "edit" ||
        normalizedStepLower === "image_edit" ||
        normalizedStepLower === "relight" ||
        normalizedStepLower === "angles" ||
        normalizedStepLower === "remove_background"
    ) {
        return "edit";
    }
    if (normalizedStepLower === "image_generation" || normalizedStepLower === "video_generation") return "output";

    if (normalizedStep === "CAE" && normalizedType === "upload") {
        return "original";
    }

    return "output";
}

export const inferWorkflowMediaRole = inferAssetMediaRole;

export default {
    ASSET_MEDIA_ROLES,
    WORKFLOW_MEDIA_ROLES,
    normalizeAssetMediaRole,
    normalizeWorkflowMediaRole,
    inferAssetMediaRole,
    inferWorkflowMediaRole,
};
