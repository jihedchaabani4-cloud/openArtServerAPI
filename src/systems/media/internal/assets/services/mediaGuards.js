/**
 * Server-side guard to ensure a media can be used as an input
 * (edit / upscale / set primary / reference in workflows context).
 *
 * Rules:
 * - Media must exist
 * - Media must be completed and have a URL
 * - If workflow_id is provided, media must belong to that workflow
 * - If project_id is provided, media must belong to that project
 */
import { inferMediaType, normalizeAllowedMediaTypes } from "#shared";
import { getAssetsServices } from "./serviceAccessor.js";
import { getMediaRepository } from "../../media/tools.js";
import { MediaError, MediaValidationError, MediaNotFoundError } from "../../errors.js";

export function assertAllowedMediaType(mediaInfo, allowedMediaTypes, resourceId = null) {
    const allowedSet =
        allowedMediaTypes instanceof Set ? allowedMediaTypes : normalizeAllowedMediaTypes(allowedMediaTypes);
    if (!allowedSet) return;
    const info = typeof mediaInfo === "string" ? { url: mediaInfo } : (mediaInfo || {});
    const detectedType = inferMediaType(info);
    if (!allowedSet.has(detectedType)) {
        const allowedList = [...allowedSet].join(", ");
        throw new MediaError(
            "UNSUPPORTED_MEDIA_TYPE",
            `Unsupported media type "${detectedType}"${resourceId ? ` for resource "${resourceId}"` : ""}. Allowed media types: ${allowedList}.`,
            {
                userMessage: `This workflow only supports ${allowedList} media.`,
                status: 400,
                statusCode: 400,
                category: "USER_FAULT",
                retryable: false,
                billingAction: "REFUND_HOLD",
                isInternal: false,
                context: {
                    detectedType,
                    allowedMediaTypes: [...allowedSet],
                    ...(resourceId ? { resourceId } : {}),
                    ...(typeof info.url === "string" && info.url.trim() ? { url: info.url.trim() } : {}),
                },
            }
        );
    }
}

export async function assertMediaUsable({
    media_id,
    asset_id = null,
    assetId = null,
    workflow_id = null,
    workflowId = null,
    project_id = null,
}, options = {}) {
    const targetAssetId = asset_id || assetId || workflow_id || workflowId || null;
    const { allowProcessing = false } = options;
    const db = options.db || getAssetsServices().db;
    if (!db) {
        throw new MediaError(
            "MEDIA_CONFIGURATION_ERROR",
            "Database repository map is required for assertMediaUsable",
            { statusCode: 500 }
        );
    }

    let targetMediaId = media_id;
    if (!targetMediaId && targetAssetId) {
        const assetRepo = db.assets || db.workflows;
        const primary = await assetRepo.getPrimaryMedia(targetAssetId);
        if (primary && primary.id) targetMediaId = primary.id;
    }

    if (!targetMediaId) {
        throw new MediaValidationError("media_id or asset_id is required to resolve media");
    }

    const mediaRepo = db.media || getMediaRepository();
    const assetMediaRepo = db?.assetMedia || db?.workflowMedia;
    let media = null;
    if (typeof assetMediaRepo?.findWithContext === "function") {
        media = await assetMediaRepo.findWithContext(targetMediaId, mediaRepo);
    } else if (typeof mediaRepo?.findWithContext === "function") {
        media = await mediaRepo.findWithContext(targetMediaId);
    } else if (typeof mediaRepo?.findById === "function") {
        media = await mediaRepo.findById(targetMediaId);
    }
    if (!media) {
        throw new MediaNotFoundError("Media not found", { resourceId: targetMediaId });
    }

    const status = (media.status || "").toString().toLowerCase();
    const hasUrl = !!media.url;

    const isProcessing = ["processing", "pending", "uploading", "in_progress", "starting", "queued"].includes(status);
    const isRejected = ["rejected", "failed", "error"].includes(status);

    // We treat as completed if status aligns, or if it doesn't match an explicit pending/error state and has a URL.
    const isCompleted = (status === "completed" || status === "success")
        || (hasUrl && !isProcessing && !isRejected);

    if (!isCompleted) {
        if (!(allowProcessing && isProcessing)) {
            throw new MediaError("MEDIA_NOT_COMPLETED", "Media is not completed yet", {
                statusCode: 403,
                category: "USER_FAULT",
            });
        }
    }

    if (targetAssetId) {
        let isLinked = false;
        const assetMediaRepo = db?.assetMedia || db?.workflowMedia;
        if (assetMediaRepo?.isMediaLinkedToWorkflow) {
            isLinked = await assetMediaRepo.isMediaLinkedToWorkflow({
                assetId: targetAssetId,
                workflowId: targetAssetId,
                mediaId: targetMediaId,
            }).catch(() => false);
        } else if (assetMediaRepo?.findByMedia) {
            const links = await assetMediaRepo.findByMedia(targetMediaId).catch(() => []);
            isLinked = links.some((row) => (row.asset_id || row.assetId || row.workflow_id || row.workflowId) === targetAssetId);
        }
        if (!isLinked) {
            throw new MediaError("MEDIA_WORKFLOW_MISMATCH", "Media does not belong to this asset", {
                statusCode: 403,
                category: "USER_FAULT",
            });
        }
    }

    if (project_id && media.project_id !== project_id) {
        throw new MediaError("MEDIA_PROJECT_MISMATCH", "Media does not belong to this project", {
            statusCode: 403,
            category: "USER_FAULT",
        });
    }

    return media;
}
