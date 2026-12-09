import { crudOperationLog } from "#shared";
import { WorkflowMediaRepository } from "./WorkflowMediaRepository.js";
import { getAssetsServices } from "../services/serviceAccessor.js";

let defaultRepo = null;

function getDefaultRepo() {
    if (!defaultRepo) {
        defaultRepo = new WorkflowMediaRepository();
    }
    return defaultRepo;
}

async function resolveAssetMediaRepo(db) {
    if (db?.assetMedia?.linkMedia) {
        return db.assetMedia;
    }
    if (db?.workflowMedia?.linkMedia) {
        return db.workflowMedia;
    }
    const configuredDb = getAssetsServices().db;
    if (configuredDb?.assetMedia?.linkMedia) {
        return configuredDb.assetMedia;
    }
    if (configuredDb?.workflowMedia?.linkMedia) {
        return configuredDb.workflowMedia;
    }
    return getDefaultRepo();
}

/**
 * Canonical write helper that links a media record to an asset container strictly in `public.asset_media`.
 * Never writes or updates `media.workflow_id`.
 *
 * Supports calling conventions:
 *   - createMediaInWorkflow({ assetId, workflowId, mediaId, role, stepId, sourceType, workflowType, parentMediaId, db, operation })
 *   - createMediaInWorkflow(db, { assetId, workflowId, mediaId, role, stepId, sourceType, workflowType, parentMediaId, operation })
 *   - createMediaInWorkflow(assetId, mediaId, role, db)
 */
export async function createMediaInWorkflow(firstArg, secondArg, thirdArg, fourthArg) {
    let db = null;
    let opts = {};

    if (typeof firstArg === "string") {
        opts = {
            assetId: firstArg,
            mediaId: secondArg,
            role: thirdArg,
        };
        db = fourthArg || null;
    } else if (secondArg && typeof secondArg === "object") {
        db = firstArg;
        opts = secondArg;
    } else if (firstArg && typeof firstArg === "object") {
        if (firstArg.assetMedia || firstArg.workflowMedia || firstArg.media || firstArg.assets || firstArg.workflows) {
            db = firstArg;
            opts = {};
        } else {
            opts = firstArg;
            db = firstArg.db || null;
        }
    }

    const {
        assetId,
        asset_id,
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        stepId,
        step_id,
        role,
        sourceType,
        source_type,
        workflowType,
        workflow_type,
        parentMediaId,
        parent_media_id,
        operation = "createMediaInWorkflow",
    } = opts;

    const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
    const resolvedMediaId = mediaId || media_id;
    const resolvedStepId = stepId || step_id;
    const resolvedParentMediaId = parentMediaId || parent_media_id || null;

    if (!resolvedAssetId || !resolvedMediaId) {
        return null;
    }

    const assetMediaRepo = await resolveAssetMediaRepo(db);
    if (!assetMediaRepo?.linkMedia) {
        return null;
    }

    try {
        const res = await assetMediaRepo.linkMedia({
            assetId: resolvedAssetId,
            workflowId: resolvedAssetId,
            mediaId: resolvedMediaId,
            ...(role ? { role } : {}),
            ...(resolvedStepId ? { stepId: resolvedStepId } : {}),
            ...(sourceType || source_type ? { sourceType: sourceType || source_type } : {}),
            ...(workflowType || workflow_type ? { workflowType: workflowType || workflow_type } : {}),
            ...(resolvedParentMediaId ? { parentMediaId: resolvedParentMediaId } : {}),
            ...(opts.is_primary !== undefined ? { is_primary: opts.is_primary } : {}),
            ...(opts.isPrimary !== undefined ? { isPrimary: opts.isPrimary } : {}),
            ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
        });
        return res || null;
    } catch (err) {
        crudOperationLog({
            operation,
            status: "warning",
            assetId: resolvedAssetId,
            workflowId: resolvedAssetId,
            mediaId: resolvedMediaId,
            message: err.message,
        });
        return null;
    }
}

export async function linkWorkflowMediaForCreatedRow(db, options = {}) {
    return createMediaInWorkflow(db, options);
}
