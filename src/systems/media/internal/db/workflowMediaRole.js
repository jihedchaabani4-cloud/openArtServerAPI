export const WORKFLOW_MEDIA_ROLES = Object.freeze([
    "output",
    "original",
    "sheet",
    "detail",
    "reference",
    "avatar",
    "turnaround",
]);

const ROLE_SET = new Set(WORKFLOW_MEDIA_ROLES);

export function normalizeWorkflowMediaRole(role) {
    const normalized = String(role || "").trim().toLowerCase();
    return ROLE_SET.has(normalized) ? normalized : null;
}

export function inferWorkflowMediaRole({ role, stepId, step_id, workflowType, workflow_type } = {}) {
    const explicitRole = normalizeWorkflowMediaRole(role);
    if (explicitRole) return explicitRole;

    const normalizedStep = String(stepId || step_id || "").trim();
    const normalizedType = String(workflowType || workflow_type || "").trim().toUpperCase();

    if (normalizedStep === "upload") return "original";
    if (normalizedStep === "image_generation" || normalizedStep === "video_generation") return "output";

    if (normalizedStep === "CAE" && normalizedType === "UPLOAD") {
        return "original";
    }

    return "output";
}

export default {
    WORKFLOW_MEDIA_ROLES,
    normalizeWorkflowMediaRole,
    inferWorkflowMediaRole,
};
