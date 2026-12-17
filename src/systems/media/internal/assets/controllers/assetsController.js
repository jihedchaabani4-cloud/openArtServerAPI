import { getAssetsServices } from "../services/serviceAccessor.js";
import { createLogger, safePublicRouteError, validateSchema, z } from "#shared";
import { MediaError, MediaValidationError } from "../../errors.js";

const controllerLogger = createLogger("controller");

function requireV1AssetService() {
    const { assetService } = getAssetsServices();
    if (!assetService) {
        throw new MediaError(
            "MEDIA_CONFIGURATION_ERROR",
            "AssetService is not configured. Call configureAssets() at bootstrap.",
            { statusCode: 500 }
        );
    }
    return assetService;
}

function createInvalidParamError(message, param) {
    const err = new MediaValidationError(message, {
        field: param,
        context: param ? { param } : {},
    });
    err.code = "invalid_parameter";
    err.errorCode = "invalid_parameter";
    if (param) err.param = param;
    return err;
}

function parseOptionalJsonMetadata(rawMetadata) {
    if (rawMetadata === undefined || rawMetadata === null || rawMetadata === "") {
        return undefined;
    }
    if (typeof rawMetadata === "string") {
        try {
            return JSON.parse(rawMetadata);
        } catch {
            throw createInvalidParamError("metadata must be valid JSON.", "metadata");
        }
    }
    return rawMetadata;
}

function parseOptionalBooleanInput(rawValue, paramName) {
    if (rawValue === undefined || rawValue === null || rawValue === "") {
        return undefined;
    }
    if (typeof rawValue === "boolean") {
        return rawValue;
    }
    if (typeof rawValue === "string") {
        const lower = rawValue.trim().toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
    }
    throw createInvalidParamError(`${paramName} must be a boolean ('true' or 'false').`, paramName);
}

const createAssetBodySchema = z
    .object({
        name: z.string().trim().min(1).max(200).nullable().optional(),
        project_id: z.string().trim().min(1).nullable().optional(),
        folder_id: z.string().trim().min(1).nullable().optional(),
        media_id: z.string().trim().min(1).nullable().optional(),
        source_url: z.string().trim().min(1).optional(),
        base64: z.string().trim().min(1).optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
        const sources = [Boolean(val.media_id), Boolean(val.source_url), Boolean(val.base64)].filter(Boolean).length;
        if (sources > 1) {
            ctx.addIssue({
                code: "custom",
                path: ["media_id"],
                message: "Provide at most one of media_id, source_url, or base64.",
            });
        }
    });

const updateAssetBodySchema = z
    .object({
        name: z.string().trim().min(1).max(200).optional(),
        folder_id: z.string().trim().min(1).nullable().optional(),
        favorited: z.boolean().optional(),
        primary_media_id: z.string().trim().min(1).nullable().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
    })
    .strict()
    .refine(
        (val) =>
            val.name !== undefined ||
            val.folder_id !== undefined ||
            val.favorited !== undefined ||
            val.primary_media_id !== undefined ||
            val.metadata !== undefined,
        {
            message: "At least one updatable field is required.",
        }
    );

const attachVersionBodySchema = z
    .object({
        media_id: z.string().trim().min(1).optional(),
        source_url: z.string().trim().min(1).optional(),
        base64: z.string().trim().min(1).optional(),
        role: z.enum(["original", "output", "edit"]).optional(),
        parent_media_id: z.string().trim().min(1).nullable().optional(),
        set_primary: z.boolean().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
    })
    .strict();

const detachVersionBodySchema = z
    .object({
        name: z.string().trim().min(1).max(200).nullable().optional(),
        project_id: z.string().trim().min(1).nullable().optional(),
        folder_id: z.string().trim().min(1).nullable().optional(),
    })
    .strict();

// ── /v1/assets CONTROLLERS ────────────────────────────────────────────────────

export async function v1ListAssets(req, res, next) {
    try {
        const userId = req.user?.id;
        const query = req.query || {};

        const includeDescendants = parseOptionalBooleanInput(query.include_descendants, "include_descendants") ?? false;
        let expandVersions = false;
        if (query.expand !== undefined && query.expand !== null && String(query.expand).trim() !== "") {
            const tokens = String(query.expand)
                .split(",")
                .map((s) => s.trim().toLowerCase())
                .filter(Boolean);
            for (const token of tokens) {
                if (token !== "versions") {
                    throw createInvalidParamError(`Unsupported expand value "${token}".`, "expand");
                }
            }
            expandVersions = tokens.includes("versions");
        }

        const result = await requireV1AssetService().listAssets({
            userId,
            projectId: query.project_id ?? null,
            folderId: query.folder_id !== undefined ? query.folder_id : undefined,
            includeDescendants,
            sourceType: query.source_type ?? null,
            favorited: query.favorited,
            mediaId: query.media_id ?? null,
            expandVersions,
            limit: query.limit,
            cursor: query.cursor ?? null,
        });

        return res.status(200).json({
            data: result.data,
            meta: result.meta,
        });
    } catch (err) {
        return next(err);
    }
}

export async function v1CreateAsset(req, res, next) {
    try {
        const userId = req.user?.id;
        const rawBody = req.body && typeof req.body === "object" ? { ...req.body } : {};

        if (req.file && rawBody.metadata !== undefined) {
            rawBody.metadata = parseOptionalJsonMetadata(rawBody.metadata);
        }

        const body = validateSchema(createAssetBodySchema, rawBody, "body");
        if (req.file && (body.media_id || body.source_url || body.base64)) {
            throw createInvalidParamError(
                "Provide either a multipart file or media_id/source_url/base64, not both.",
                "file"
            );
        }

        const asset = await requireV1AssetService().createAssetWithOptionalMedia({
            userId,
            name: body.name ?? null,
            projectId: body.project_id ?? null,
            folderId: body.folder_id ?? null,
            mediaId: body.media_id ?? null,
            source: req.file || body.source_url || body.base64 || null,
            metadata: body.metadata ?? {},
        });

        return res.status(201).json({ data: asset });
    } catch (err) {
        return next(err);
    }
}

export async function v1GetAsset(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const asset = await requireV1AssetService().getAsset({ assetId: id, userId });
        return res.status(200).json({ data: asset });
    } catch (err) {
        return next(err);
    }
}

export async function v1UpdateAsset(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const body = validateSchema(updateAssetBodySchema, req.body || {}, "body");

        const asset = await requireV1AssetService().updateAssetV1({
            assetId: id,
            userId,
            name: body.name,
            folderId: body.folder_id,
            favorited: body.favorited,
            primaryMediaId: body.primary_media_id,
            metadata: body.metadata,
        });

        return res.status(200).json({ data: asset });
    } catch (err) {
        return next(err);
    }
}

export async function v1DeleteAsset(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const permanent = parseOptionalBooleanInput(req.query?.permanent, "permanent") ?? false;

        const result = await requireV1AssetService().deleteAssetV1({
            assetId: id,
            userId,
            permanent,
        });

        return res.status(200).json({ data: result });
    } catch (err) {
        return next(err);
    }
}

export async function v1ListAssetVersions(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const versions = await requireV1AssetService().listVersions({ assetId: id, userId });
        return res.status(200).json({ data: versions });
    } catch (err) {
        return next(err);
    }
}

export async function v1AttachAssetVersion(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const rawBody = req.body && typeof req.body === "object" ? { ...req.body } : {};

        if (req.file) {
            if (rawBody.set_primary !== undefined) {
                rawBody.set_primary = parseOptionalBooleanInput(rawBody.set_primary, "set_primary");
            }
            if (rawBody.metadata !== undefined) {
                rawBody.metadata = parseOptionalJsonMetadata(rawBody.metadata);
            }
        }

        const body = validateSchema(attachVersionBodySchema, rawBody, "body");
        const source = req.file || body.source_url || body.base64 || null;

        if (req.file && (body.media_id || body.source_url || body.base64)) {
            throw createInvalidParamError(
                "Provide either a multipart file or media_id/source_url/base64, not both.",
                "file"
            );
        }
        if (!body.media_id && !source) {
            throw createInvalidParamError("Provide media_id, file, source_url, or base64.", "media_id");
        }
        if (body.media_id && source) {
            throw createInvalidParamError("Provide either media_id or a file/source upload, not both.", "media_id");
        }

        const version = await requireV1AssetService().attachVersion({
            assetId: id,
            userId,
            mediaId: body.media_id ?? null,
            source,
            role: body.role ?? "output",
            parentMediaId: body.parent_media_id ?? null,
            setPrimary: body.set_primary ?? true,
            metadata: body.metadata ?? {},
        });

        return res.status(201).json({ data: version });
    } catch (err) {
        return next(err);
    }
}

export async function v1DeleteAssetVersion(req, res, next) {
    try {
        const { id } = req.params || {};
        const mediaId = req.params?.media_id ?? req.params?.mediaId;
        const userId = req.user?.id;

        const result = await requireV1AssetService().deleteVersion({
            assetId: id,
            mediaId,
            userId,
        });

        return res.status(200).json({ data: result });
    } catch (err) {
        return next(err);
    }
}

export async function v1DetachAssetVersion(req, res, next) {
    try {
        const { id } = req.params || {};
        const mediaId = req.params?.media_id ?? req.params?.mediaId;
        const userId = req.user?.id;
        const body = validateSchema(detachVersionBodySchema, req.body || {}, "body");

        const newAsset = await requireV1AssetService().detachVersion({
            assetId: id,
            mediaId,
            userId,
            name: body.name ?? null,
            projectId: body.project_id ?? null,
            folderId: body.folder_id ?? null,
        });

        return res.status(201).json({ data: newAsset });
    } catch (err) {
        return next(err);
    }
}

// Clean v1 named aliases (legacy `deleteAsset` remains untouched below until T6 gateway cutover)
export {
    v1ListAssets as listAssets,
    v1CreateAsset as createAsset,
    v1GetAsset as getAsset,
    v1UpdateAsset as updateAsset,
    v1ListAssetVersions as listAssetVersions,
    v1AttachAssetVersion as attachAssetVersion,
    v1DeleteAssetVersion as deleteAssetVersion,
    v1DetachAssetVersion as detachAssetVersion,
};

// ── LEGACY EXPRESS CONTROLLERS (preserved until T6 public/api.js cutover) ─────
// All mutable CRUD actions delegate to AssetService / TrashService.
// Controllers handle only: auth, request validation, response shaping.

// ── PATCH /api/workflows/:id ──────────────────────────────────────────────────
export const patchAsset = async (req, res) => {
    const { id } = req.params;
    const cleanId = String(id || "").replace(/^(?:workflows|assets)\//, "").trim();
    const userId = req.user?.id;
    controllerLogger.debug({ assetId: cleanId, userId }, `PATCH /api/workflows/${cleanId}`);

    try {
        const { assetService } = getAssetsServices();
        const result = await assetService.patchAsset({
            id: cleanId,
            userId,
            body: req.body || {},
            req,
        });

        const asset = result.asset || result.workflow;
        controllerLogger.info({ assetId: cleanId }, `patchAsset ${cleanId} success`);
        return res.json({ ok: true, asset, workflow: asset, display_name: result.displayName });
    } catch (err) {
        controllerLogger.error({ assetId: cleanId, err }, `patchAsset ${cleanId} failed: ${err.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({
            ok: false,
            code: statusCode >= 500 ? "INTERNAL_ERROR" : (err.code || err.errorCode || errorCode),
            message: publicMessage,
        });
    }
};

// ── DELETE /api/workflows/:id ─────────────────────────────────────────────────
export const deleteAsset = async (req, res) => {
    const { id } = req.params;
    const userId = req.user.id;
    const trash = req.query?.trash ?? req.body?.trash;

    try {
        const { trashService } = getAssetsServices();
        const result = await trashService.requestDelete({ kind: "workflow", id, userId, trash, req });

        return res.json({
            ok: true,
            deleted_asset_id:    result.assetId || result.workflowId,
            deleted_workflow_id: result.workflowId || result.assetId,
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
export const bulkDeleteAssets = async (req, res) => {
    const userId = req.user.id;
    const targetIds = req.body?.asset_ids ?? req.body?.assetIds ?? req.body?.workflow_ids ?? req.body?.workflowIds;
    const trash = req.query?.trash ?? req.body?.trash;

    try {
        const { trashService } = getAssetsServices();
        const result = await trashService.requestDeleteMany({
            ids: targetIds,
            userId,
            trash,
            req,
        });

        return res.json({
            ok: true,
            asset_ids:    result.asset_ids || result.workflow_ids,
            workflow_ids: result.workflow_ids || result.asset_ids,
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

        const { assetService } = getAssetsServices();
        const result = await assetService.toggleLike({ assetId: id, userId, req });
        return res.json({ ok: true, favorited: result.favorited });
    } catch (err) {
        controllerLogger.error({ assetId: req.params.id, err }, `Error toggling like for asset ${req.params.id}: ${err.message}`);
        const { statusCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, message: publicMessage });
    }
};

// ── PATCH /api/workflows/like (bulk) ─────────────────────────────────────────
export const bulkToggleLike = async (req, res) => {
    try {
        const userId = req.user.id;
        const rawIds = req.body?.asset_ids ?? req.body?.assetIds ?? req.body?.workflow_ids ?? req.body?.workflowIds;

        const { assetService } = getAssetsServices();
        const result = await assetService.bulkToggleLike({
            assetIds:  rawIds,
            favorited: req.body?.favorited,
            userId,
            req,
        });

        return res.json({
            ok:           true,
            asset_ids:    result.asset_ids || result.workflow_ids,
            workflow_ids: result.workflow_ids || result.asset_ids,
            count:        result.count,
            favorited:    result.favorited,
            assets:       result.assets || result.workflows,
            workflows:    result.workflows || result.assets,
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

        const { assetService } = getAssetsServices();
        const result = await assetService.setPrimaryMedia({
            assetId: id,
            mediaId: targetMediaId,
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
        controllerLogger.error({ assetId: req.params.id, err }, `Error setting primary media for asset ${req.params.id}: ${err.message}`);
        const { statusCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, message: publicMessage });
    }
};

// ── GET /api/workflows/workflow-by-media/:media_id ───────────────────────────
export const getAssetByMedia = async (req, res) => {
    try {
        const { media_id } = req.params;
        const userId = req.user.id;

        const { projectReadService } = getAssetsServices();
        const result = await projectReadService.getWorkflowByMedia({ mediaId: media_id, userId, req });
        return res.json({ ok: true, workflow: result.workflow, items: result.items });
    } catch (err) {
        controllerLogger.error({ mediaId: req.params.media_id, err }, `Error fetching asset by media: ${err.message}`);
        const { statusCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, message: publicMessage });
    }
};

// ── POST /api/workflows/detach-media ─────────────────────────────────────────
export const detachMediaToNewAsset = async (req, res) => {
    try {
        const { media_id, project_id, display_name } = req.body || {};
        const userId = req.user.id;

        const { assetService } = getAssetsServices();
        const result = await assetService.detachMedia({
            mediaId:     media_id,
            projectId:   project_id,
            displayName: display_name,
            userId,
            req,
        });

        const asset = result.asset || result.workflow;
        return res.json({ ok: true, asset, workflow: asset });
    } catch (err) {
        controllerLogger.error({ mediaId: req.body?.media_id, err }, `Error detaching media to new asset: ${err.message}`);
        const { statusCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, message: publicMessage });
    }
};

// ── DELETE /api/workflows/media/:media_id ─────────────────────────────────────
export const deleteMedia = async (req, res) => {
    try {
        const { media_id } = req.params;
        const assetId =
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

        const { assetService } = getAssetsServices();
        const result = await assetService.deleteMedia({ mediaId: media_id, assetId, userId, req });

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
