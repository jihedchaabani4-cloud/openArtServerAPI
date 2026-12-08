import { supabase, supabaseAdmin } from "../../core/db/mediaClient.js";
import { createLogger } from "#shared";
import { createMediaInWorkflow, linkWorkflowMediaForCreatedRow } from "./workflowMediaLinker.js";
import { inferAssetMediaRole } from "./workflowMediaRole.js";

export { createMediaInWorkflow, linkWorkflowMediaForCreatedRow };

const workflowMediaOpsLogger = createLogger("workflow-media-ops");

async function safe(fn) {
    try {
        return await fn();
    } catch {
        return null;
    }
}

export async function markMediaStatus(db, media_id, status, error_message = null) {
    return safe(() => db.media.updateFields(media_id, { status, error_message }));
}

/**
 * Specifically marks a media as failed and records the error message.
 * Handles both Error objects and string messages.
 */
export async function markMediaFailed(db, media_id, error) {
    let message = "sorry famam mouchkla 7awel a fuie momment";

    if (error && typeof error.getDisplayMessage === "function") {
        message = error.getDisplayMessage();
    } else if (typeof error === "string") {
        message = error;
    }

    if (error?.message) {
        workflowMediaOpsLogger.error({ mediaId: media_id, message: error.message }, "markMediaFailed technical details");
    }

    return markMediaStatus(db, media_id, "failed", message);
}

/**
 * Append a new versioned media item to an existing asset container via `attach_asset_media` RPC,
 * atomically incrementing `version_number`, recording `parent_media_id`, and optionally swapping primary.
 */
export async function appendMediaToAsset(
    db,
    {
        assetId,
        asset_id,
        workflowId,
        workflow_id,
        mediaId,
        media_id,
        mediaData,
        role = null,
        parentMediaId = null,
        parent_media_id = null,
        setAsPrimary = true,
        setPrimary,
        initialStatus = null,
        metadata = {},
    } = {}
) {
    const resolvedAssetId = assetId || asset_id || workflowId || workflow_id;
    const resolvedSetPrimary = setPrimary !== undefined ? Boolean(setPrimary) : Boolean(setAsPrimary);
    const {
        workflow_id: _ignoredWfId,
        asset_id: _ignoredAssetId,
        ...cleanMediaData
    } = mediaData || {};

    let media;
    const existingMediaId = mediaId || media_id || null;
    if (existingMediaId && !mediaData) {
        media = { id: existingMediaId };
    } else {
        media = await db.media.createMedia({
            ...cleanMediaData,
            ...(existingMediaId && !cleanMediaData.id ? { id: existingMediaId } : {}),
            ...(initialStatus ? { status: initialStatus } : {}),
        });
    }

    const resolvedParentMediaId =
        parentMediaId ||
        parent_media_id ||
        cleanMediaData?.generation_config?.source_media_id ||
        null;
    const resolvedRole = inferAssetMediaRole({
        role,
        stepId: mediaData?.step_id,
    });

    const linkRepo = db?.assetMedia || db?.workflowMedia || null;
    let attachResult = null;

    if (typeof linkRepo?.attachVersion === "function") {
        attachResult = await linkRepo.attachVersion({
            assetId: resolvedAssetId,
            mediaId: media?.id,
            role: resolvedRole,
            parentMediaId: resolvedParentMediaId,
            setPrimary: resolvedSetPrimary,
            metadata: metadata && typeof metadata === "object" ? metadata : {},
        });
    } else {
        attachResult = await createMediaInWorkflow(db, {
            assetId: resolvedAssetId,
            workflowId: resolvedAssetId,
            mediaId: media?.id,
            stepId: mediaData?.step_id,
            role: resolvedRole,
            parentMediaId: resolvedParentMediaId,
            isPrimary: resolvedSetPrimary,
            metadata: metadata && typeof metadata === "object" ? metadata : {},
            operation: "appendMediaToAsset:linkAssetMedia",
        });

        if (resolvedSetPrimary) {
            if (linkRepo?.setPrimaryMedia) {
                await linkRepo.setPrimaryMedia({ assetId: resolvedAssetId, workflowId: resolvedAssetId, mediaId: media.id });
            } else if ((db?.assets || db?.workflows)?.updatePrimaryMedia) {
                await (db.assets || db.workflows).updatePrimaryMedia(resolvedAssetId, media.id);
            }
        }
    }

    return {
        ...media,
        asset_id: resolvedAssetId,
        workflow_id: resolvedAssetId,
        version_number: attachResult?.version_number ?? null,
        parent_media_id: attachResult?.parent_media_id ?? resolvedParentMediaId,
        role: attachResult?.role ?? resolvedRole,
        is_primary: attachResult?.is_primary ?? resolvedSetPrimary,
    };
}

export const appendMediaToWorkflow = appendMediaToAsset;

function normalizeSourceType(sourceType, workflowType) {
    const raw = String(sourceType || workflowType || "generation").trim().toLowerCase();
    return raw === "upload" ? "upload" : "generation";
}

/**
 * Collapses generation/upload intake placeholder creation (project ownership check + asset insert +
 * placeholder media insert with generation_config + asset_media v1 primary link) into a single
 * atomic SQL RPC (`create_asset_placeholder_atomic`).
 *
 * Safely falls back to the multi-step `db` repository calls when:
 *   - plain mock `db` objects or monkey-patched repository methods are injected in unit tests, OR
 *   - the RPC is not yet present in PostgREST schema cache (PGRST202).
 *
 * @param {Object} db
 * @param {Object} params
 * @returns {Promise<{ assetId: string, workflowId: string, mediaId: string, versionNumber: number, role?: string, sourceType: string, sourceAssetId: string|null, mediaType: string|null, atomic: boolean }>}
 */
export async function createAssetPlaceholderAtomic(
    db,
    {
        assetId,
        workflowId,
        mediaId,
        projectId,
        userId,
        displayName,
        sourceType = null,
        source_type = null,
        workflowType = "GENERATION",
        sourceAssetId = null,
        source_asset_id = null,
        assetMetadata = null,
        asset_metadata = null,
        folderId = null,
        stepId = "GEN",
        width = 1024,
        height = 1024,
        role = null,
        generationConfig = null,
        mediaType = null,
        metadata = null,
        operation = "createAssetPlaceholderAtomic:linkAssetMedia",
        rpcClient = null,
    }
) {
    const resolvedAssetId = assetId || workflowId || null;
    const resolvedSourceType = normalizeSourceType(sourceType || source_type, workflowType);
    const resolvedSourceAssetId = sourceAssetId || source_asset_id || null;
    const resolvedAssetMetadata =
        assetMetadata && typeof assetMetadata === "object" && !Array.isArray(assetMetadata)
            ? assetMetadata
            : asset_metadata && typeof asset_metadata === "object" && !Array.isArray(asset_metadata)
                ? asset_metadata
                : null;
    const resolvedRole = inferAssetMediaRole({
        role,
        stepId,
        sourceType: resolvedSourceType,
        workflowType,
    });
    const resolvedWidth = Number(width) > 0 ? Number(width) : 1024;
    const resolvedHeight = Number(height) > 0 ? Number(height) : 1024;
    const resolvedMediaType =
        mediaType ||
        (typeof stepId === "string" && stepId.toLowerCase().includes("audio")
            ? "audio"
            : typeof stepId === "string" && stepId.toLowerCase().includes("video")
                ? "video"
                : null);

    const assetsRepo = db?.assets || db?.workflows || null;
    const hasMockedRepos = Boolean(
        (assetsRepo && (
            Object.prototype.hasOwnProperty.call(assetsRepo, "createWorkflow") ||
            Object.prototype.hasOwnProperty.call(assetsRepo, "createAsset") ||
            Object.getPrototypeOf(assetsRepo) === Object.prototype
        )) ||
        (db?.media && (
            Object.prototype.hasOwnProperty.call(db.media, "createMedia") ||
            Object.getPrototypeOf(db.media) === Object.prototype
        ))
    );

    const client =
        rpcClient ||
        (typeof db?.rpc === "function" ? db : null) ||
        (!hasMockedRepos ? (supabaseAdmin || supabase) : null);

    if (client && typeof client.rpc === "function") {
        const { data, error } = await client.rpc("create_asset_placeholder_atomic", {
            p_project_id: projectId,
            p_user_id: userId,
            p_display_name: displayName || "Untitled Asset",
            p_source_type: resolvedSourceType,
            p_folder_id: folderId ?? null,
            p_step_id: stepId,
            p_width: resolvedWidth,
            p_height: resolvedHeight,
            p_role: resolvedRole,
            p_generation_config: generationConfig ?? null,
            p_asset_id: resolvedAssetId,
            p_media_id: mediaId || null,
            ...(resolvedMediaType ? { p_media_type: resolvedMediaType } : {}),
            ...(metadata && typeof metadata === "object" ? { p_metadata: metadata } : {}),
            ...(resolvedSourceAssetId ? { p_source_asset_id: resolvedSourceAssetId } : {}),
            ...(resolvedAssetMetadata ? { p_asset_metadata: resolvedAssetMetadata } : {}),
        });

        const returnedAssetId = data?.asset_id || data?.workflow_id || null;
        if (!error && returnedAssetId && data?.media_id) {
            return {
                assetId: returnedAssetId,
                workflowId: returnedAssetId,
                mediaId: data.media_id,
                versionNumber: data.version_number ?? 1,
                role: data.role || resolvedRole,
                sourceType: data.source_type || resolvedSourceType,
                sourceAssetId: data.source_asset_id ?? resolvedSourceAssetId,
                mediaType: data.media_type ?? resolvedMediaType,
                atomic: true,
            };
        }

        const isMissingRpc = Boolean(
            error && (error.code === "PGRST202" || String(error.message || "").toLowerCase().includes("schema cache"))
        );

        if (error && !isMissingRpc) {
            throw error;
        }

        if (isMissingRpc) {
            workflowMediaOpsLogger.warn(
                { rpc: "create_asset_placeholder_atomic", err: error.message },
                "RPC create_asset_placeholder_atomic not found in schema cache, falling back to multi-step persistence"
            );
        }
    }

    // Multi-step fallback (for injected mock db objects in tests or pre-migration environments)
    const createContainerFn =
        typeof assetsRepo?.createAsset === "function"
            ? assetsRepo.createAsset.bind(assetsRepo)
            : assetsRepo?.createWorkflow?.bind(assetsRepo);

    await createContainerFn({
        id: resolvedAssetId,
        project_id: projectId,
        display_name: displayName,
        source_type: resolvedSourceType,
        workflow_type: resolvedSourceType.toUpperCase(),
        ...(resolvedSourceAssetId ? { source_asset_id: resolvedSourceAssetId } : {}),
        ...(resolvedAssetMetadata ? { metadata: resolvedAssetMetadata } : {}),
        folder_id: folderId,
        user_id: userId,
    });

    await db.media.createMedia({
        id: mediaId,
        project_id: projectId,
        step_id: stepId,
        url: null,
        width,
        height,
        status: "processing",
        generation_config: generationConfig,
        ...(resolvedMediaType ? { media_type: resolvedMediaType } : {}),
        ...(metadata && typeof metadata === "object" ? { metadata } : {}),
    });

    await createMediaInWorkflow(db, {
        assetId: resolvedAssetId,
        workflowId: resolvedAssetId,
        mediaId,
        stepId,
        sourceType: resolvedSourceType,
        workflowType: resolvedSourceType.toUpperCase(),
        isPrimary: true,
        ...(role ? { role } : {}),
        operation,
    });

    return {
        assetId: resolvedAssetId,
        workflowId: resolvedAssetId,
        mediaId,
        versionNumber: 1,
        role: resolvedRole,
        sourceType: resolvedSourceType,
        sourceAssetId: resolvedSourceAssetId,
        mediaType: resolvedMediaType,
        atomic: false,
    };
}

export const createGenerationPlaceholderAtomic = createAssetPlaceholderAtomic;
