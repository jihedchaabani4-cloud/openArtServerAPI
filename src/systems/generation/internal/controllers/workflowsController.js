import { getGenerationServices } from "../services/serviceAccessor.js";
import { createLogger, safePublicRouteError } from "#shared";

const controllerLogger = createLogger("controller");

// ── EXPRESS CONTROLLERS ───────────────────────────────────────────────────────
// All mutable CRUD actions delegate to WorkflowLifecycleService.
// Controllers handle only: auth, request validation, response shaping.

// ── PATCH /api/workflows/:id ──────────────────────────────────────────────────
export const patchWorkflow = async (req, res) => {
    const { id } = req.params;
    const cleanId = String(id || "").replace(/^(?:workflows|assets)\//, "").trim();
    const userId = req.user?.id;
    controllerLogger.debug({ assetId: cleanId, workflowId: cleanId, userId }, `PATCH /api/workflows/${cleanId}`);

    try {
        const { workflowService } = getGenerationServices();
        const result = await workflowService.patchWorkflow({
            id: cleanId,
            userId,
            body: req.body || {},
            req,
        });

        controllerLogger.info({ assetId: cleanId, workflowId: cleanId }, `patchWorkflow ${cleanId} success`);
        return res.json({ ok: true, asset: result.workflow, workflow: result.workflow, display_name: result.displayName });
    } catch (err) {
        controllerLogger.error({ workflowId: cleanId, err }, `patchWorkflow ${cleanId} failed: ${err.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({
            ok: false,
            code: statusCode >= 500 ? "INTERNAL_ERROR" : (err.code || err.errorCode || errorCode),
            message: publicMessage,
        });
    }
};

// ── DELETE /api/workflows/:id ─────────────────────────────────────────────────
export const deleteWorkflow = async (req, res) => {
    const { id } = req.params;
    const userId = req.user.id;
    const trash = req.query?.trash ?? req.body?.trash;

    try {
        const { trashService } = getGenerationServices();
        const result = await trashService.requestDelete({ kind: "workflow", id, userId, trash, req });

        return res.json({
            ok: true,
            deleted_asset_id:    result.assetId || result.workflowId,
            deleted_workflow_id: result.workflowId,
            deleted_media_count: result.deletedMediaCount || 0,
            storage_failures:    result.storageFailures?.length || 0,
            ...(result.trashed ? { trashed: true } : {}),
        });
    } catch (err) {
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        const resolvedCode = statusCode >= 500 ? "INTERNAL_ERROR" : (err.errorCode || err.code || errorCode);
        return res.status(statusCode).json({
            ok: false,
            ...(resolvedCode ? { errorCode: resolvedCode } : {}),
            message: publicMessage,
        });
    }
};

// ── DELETE /api/workflows (bulk) ──────────────────────────────────────────────
export const bulkDeleteWorkflows = async (req, res) => {
    const userId = req.user.id;
    const targetIds = req.body?.asset_ids ?? req.body?.assetIds ?? req.body?.workflow_ids ?? req.body?.workflowIds;
    const trash = req.query?.trash ?? req.body?.trash;

    try {
        const { trashService } = getGenerationServices();
        const result = await trashService.requestDeleteMany({
            ids: targetIds,
            userId,
            trash,
            req,
        });

        return res.json({
            ok: true,
            asset_ids:    result.asset_ids || result.workflow_ids,
            workflow_ids: result.workflow_ids,
            count:        result.count,
            results:      result.results,
            ...(result.trashed ? { trashed: true } : {}),
        });
    } catch (err) {
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        const resolvedCode = statusCode >= 500 ? "INTERNAL_ERROR" : (err.errorCode || err.code || errorCode);
        return res.status(statusCode).json({
            ok: false,
            ...(resolvedCode ? { errorCode: resolvedCode } : {}),
            message: publicMessage,
        });
    }
};

// ── PATCH /api/workflows/:id/like ─────────────────────────────────────────────
export const toggleLike = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user.id;

        const { workflowService } = getGenerationServices();
        const result = await workflowService.toggleLike({ assetId: id, workflowId: id, userId, req });
        return res.json({ ok: true, favorited: result.favorited });
    } catch (err) {
        controllerLogger.error({ workflowId: req.params.id, err }, `Error toggling like for workflow ${req.params.id}: ${err.message}`);
        const { statusCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, message: publicMessage });
    }
};

// ── PATCH /api/workflows/like (bulk) ─────────────────────────────────────────
export const bulkToggleLike = async (req, res) => {
    try {
        const userId = req.user.id;
        const rawIds = req.body?.asset_ids ?? req.body?.assetIds ?? req.body?.workflow_ids ?? req.body?.workflowIds;

        const { workflowService } = getGenerationServices();
        const result = await workflowService.bulkToggleLike({
            assetIds:    rawIds,
            workflowIds: rawIds,
            favorited:   req.body?.favorited,
            userId,
            req,
        });

        return res.json({
            ok:           true,
            asset_ids:    result.asset_ids || result.workflow_ids,
            workflow_ids: result.workflow_ids,
            count:        result.count,
            favorited:    result.favorited,
            assets:       result.assets || result.workflows,
            workflows:    result.workflows,
        });
    } catch (err) {
        controllerLogger.error({ err }, `Bulk like error: ${err.message}`);
        const { statusCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, message: publicMessage });
    }
};


// ── PATCH /api/workflows/:id/primary-media ────────────────────────────────────
export const setPrimaryMedia = async (req, res) => {
    try {
        const { id } = req.params;
        const targetMediaId = req.body?.primaryMediaId !== undefined
            ? req.body.primaryMediaId
            : (req.body?.media_id ?? req.body?.mediaId);
        const userId = req.user.id;

        const { workflowService } = getGenerationServices();
        const result = await workflowService.setPrimaryMedia({
            assetId:    id,
            workflowId: id,
            mediaId:    targetMediaId,
            userId,
            req,
        });

        const resolvedId = result?.primaryMediaId ?? result?.primary_media_id ?? targetMediaId;
        return res.json({
            ok: true,
            primaryMediaId: resolvedId,
            primary_media_id: resolvedId,
        });
    } catch (err) {
        controllerLogger.error({ workflowId: req.params.id, err }, `Error setting primary media for workflow ${req.params.id}: ${err.message}`);
        const { statusCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, message: publicMessage });
    }
};

// ── GET /api/workflows/workflow-by-media/:media_id ───────────────────────────
export const getWorkflowByMedia = async (req, res) => {
    try {
        const { media_id } = req.params;
        const userId = req.user.id;

        const { projectReadService } = getGenerationServices();
        const result = await projectReadService.getWorkflowByMedia({ mediaId: media_id, userId, req });
        return res.json({ ok: true, workflow: result.workflow, items: result.items });
    } catch (err) {
        controllerLogger.error({ mediaId: req.params.media_id, err }, `Error fetching workflow by media: ${err.message}`);
        const { statusCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, message: publicMessage });
    }
};

// ── POST /api/workflows/detach-media ─────────────────────────────────────────
export const detachMediaToNewWorkflow = async (req, res) => {
    try {
        const { media_id, project_id, display_name } = req.body || {};
        const userId = req.user.id;

        const { workflowService } = getGenerationServices();
        const result = await workflowService.detachMedia({
            mediaId:     media_id,
            projectId:   project_id,
            displayName: display_name,
            userId,
            req,
        });

        return res.json({ ok: true, workflow: result.workflow });
    } catch (err) {
        controllerLogger.error({ mediaId: req.body?.media_id, err }, `Error detaching media to new workflow: ${err.message}`);
        const { statusCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, message: publicMessage });
    }
};

// ── DELETE /api/workflows/media/:media_id ─────────────────────────────────────
export const deleteMedia = async (req, res) => {
    try {
        const { media_id } = req.params;
        const workflowId =
            req.params?.asset_id ||
            req.params?.workflow_id ||
            req.query?.asset_id ||
            req.query?.assetId ||
            req.query?.workflow_id ||
            req.query?.workflowId ||
            req.body?.asset_id ||
            req.body?.assetId ||
            req.body?.workflow_id ||
            req.body?.workflowId ||
            null;
        const userId = req.user.id;

        const { workflowService } = getGenerationServices();
        const result = await workflowService.deleteMedia({ mediaId: media_id, assetId: workflowId, workflowId, userId, req });

        return res.json({
            ok:                    true,
            deleted:               result.deleted,
            workflow_deleted:      result.workflow_deleted,
            next_primary_media_id: result.next_primary_media_id,
        });
    } catch (err) {
        controllerLogger.error({ mediaId: req.params.media_id, err }, `Error deleting media ${req.params.media_id}: ${err.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        const resolvedCode = statusCode >= 500 ? "INTERNAL_ERROR" : (err.errorCode || err.code || errorCode);
        return res.status(statusCode).json({
            ok: false,
            ...(resolvedCode ? { errorCode: resolvedCode } : {}),
            message: publicMessage,
        });
    }
};

// ── GET /api/v2/workflows/health ──────────────────────────────────────────────
export const getWorkflowHealth = (req, res) => {
    return res.json({ engine: "v3", status: "ok" });
};

// ── POST /api/v2/workflows/run ────────────────────────────────────────────────
export const runWorkflowDisabled = (req, res) => {
    return res.status(404).json({
        code: "ENDPOINT_DISABLED",
        message: "POST /api/v2/workflows/run is disabled. Use /api/images/generated or /api/video/generated.",
    });
};

