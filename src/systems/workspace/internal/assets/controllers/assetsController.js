/**
 * System 4: Media & Storage — Assets `/v1/assets` Controller
 */
import { getAssetsServices } from "../services/serviceAccessor.js";
import { validateSchema, z } from "#shared";
import { MediaError, MediaValidationError } from "../../errors.js";

function requireAssetService() {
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

export async function listAssets(req, res, next) {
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

        const result = await requireAssetService().listAssets({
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

export async function createAsset(req, res, next) {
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

        const asset = await requireAssetService().createAssetWithOptionalMedia({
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

export async function getAsset(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const asset = await requireAssetService().getAsset({ assetId: id, userId });
        return res.status(200).json({ data: asset });
    } catch (err) {
        return next(err);
    }
}

export async function updateAsset(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const body = validateSchema(updateAssetBodySchema, req.body || {}, "body");

        const asset = await requireAssetService().updateAssetV1({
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

export async function deleteAsset(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const permanent = parseOptionalBooleanInput(req.query?.permanent, "permanent") ?? false;

        const result = await requireAssetService().deleteAssetV1({
            assetId: id,
            userId,
            permanent,
        });

        return res.status(200).json({ data: result });
    } catch (err) {
        return next(err);
    }
}

export async function listAssetVersions(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const versions = await requireAssetService().listVersions({ assetId: id, userId });
        return res.status(200).json({ data: versions });
    } catch (err) {
        return next(err);
    }
}

export async function attachAssetVersion(req, res, next) {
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

        const version = await requireAssetService().attachVersion({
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

export async function deleteAssetVersion(req, res, next) {
    try {
        const { id } = req.params || {};
        const mediaId = req.params?.media_id ?? req.params?.mediaId;
        const userId = req.user?.id;

        const result = await requireAssetService().deleteVersion({
            assetId: id,
            mediaId,
            userId,
        });

        return res.status(200).json({ data: result });
    } catch (err) {
        return next(err);
    }
}

export async function detachAssetVersion(req, res, next) {
    try {
        const { id } = req.params || {};
        const mediaId = req.params?.media_id ?? req.params?.mediaId;
        const userId = req.user?.id;
        const body = validateSchema(detachVersionBodySchema, req.body || {}, "body");

        const newAsset = await requireAssetService().detachVersion({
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
