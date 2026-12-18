/**
 * System 4: Media & Storage — Elements `/v1/elements` Controller
 *
 * HTTP adapter for the standalone Element Reference module.
 * All business logic lives in ElementService / ElementMediaService.
 */

import { getElementService, getElementMediaService } from "../services/serviceAccessor.js";
import {
    AppError,
    ValidationError,
    validateSchema,
    z,
} from "#shared";

const HTTP_URL_SCHEMA = z
    .string()
    .trim()
    .min(1)
    .refine((val) => /^https?:\/\//i.test(val), {
        message: "Must be a valid http:// or https:// URL.",
    });

const CREATE_ELEMENT_SCHEMA = z.object({
    name: z.string().trim().min(1, "name is required").max(200),
    project_id: z.string().trim().min(1).nullable().optional(),
    description: z.string().trim().max(5000).nullable().optional(),
    element_type: z.string().trim().min(1).max(100).optional(),
    guidelines: z
        .union([
            z.string().trim().max(5000),
            z.array(z.string().trim().min(1).max(1000)).max(50),
        ])
        .nullable()
        .optional(),
    favorited: z.boolean().optional(),
    media_ids: z.array(z.string().trim().min(1)).optional(),
    auto_analyze: z.boolean().optional(),
});

const UPDATE_ELEMENT_SCHEMA = z.object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(5000).nullable().optional(),
    element_type: z.string().trim().min(1).max(100).optional(),
    guidelines: z
        .union([
            z.string().trim().max(5000),
            z.array(z.string().trim().min(1).max(1000)).max(50),
        ])
        .nullable()
        .optional(),
    favorited: z.boolean().optional(),
    cover_media_id: z.string().trim().min(1).nullable().optional(),
});

const ADD_ELEMENT_MEDIA_SCHEMA = z.object({
    media_id: z.string().trim().min(1).nullable().optional(),
    source_url: HTTP_URL_SCHEMA.nullable().optional(),
    base64: z.string().trim().min(1).nullable().optional(),
});

const ANALYZE_ELEMENT_SCHEMA = z.object({
    element_type: z.string().trim().min(1).max(100).optional(),
});

function requireAuthenticatedUserId(req) {
    const userId = req?.user?.id;
    if (!userId || userId === "anonymous") {
        throw new AppError("unauthorized", "Authentication required.", {
            statusCode: 401,
            category: "USER_FAULT",
        });
    }
    return userId;
}

function parseOptionalBooleanParam(rawValue, paramName) {
    if (rawValue === undefined || rawValue === null || rawValue === "") {
        return undefined;
    }
    if (typeof rawValue === "boolean") return rawValue;
    if (typeof rawValue === "string") {
        const lower = rawValue.trim().toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
    }
    const err = new ValidationError("invalid_parameter", `${paramName} must be "true" or "false".`, {
        statusCode: 400,
        context: { param: paramName },
    });
    err.param = paramName;
    throw err;
}

/**
 * GET /v1/elements
 */
export async function listElements(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const query = req.query || {};
        const projectId =
            typeof query.project_id === "string" && query.project_id.trim()
                ? query.project_id.trim()
                : null;
        const elementType =
            typeof query.element_type === "string" && query.element_type.trim()
                ? query.element_type.trim().toLowerCase()
                : null;
        const favorited = parseOptionalBooleanParam(query.favorited, "favorited");

        const elementService = getElementService();
        const result = await elementService.listElements({
            userId,
            projectId,
            elementType,
            favorited,
            limit: query.limit,
            cursor: query.cursor,
        });

        return res.status(200).json({
            data: result.data,
            meta: result.meta,
        });
    } catch (err) {
        return next(err);
    }
}

/**
 * POST /v1/elements
 * Background Vision AI analysis is strictly opt-in (`auto_analyze === true`, default `false`).
 */
export async function createElement(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const parsed = validateSchema(CREATE_ELEMENT_SCHEMA, req.body || {}, "body");

        const elementService = getElementService();
        const element = await elementService.createElementV1({
            userId,
            name: parsed.name,
            projectId: parsed.project_id ?? null,
            description: parsed.description ?? null,
            elementType: parsed.element_type ?? "object",
            guidelines: parsed.guidelines ?? "",
            favorited: parsed.favorited ?? false,
            mediaIds: parsed.media_ids ?? [],
            autoAnalyze: parsed.auto_analyze === true,
        });

        return res.status(201).json({ data: element });
    } catch (err) {
        return next(err);
    }
}

/**
 * GET /v1/elements/:id
 */
export async function getElement(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const elementId = req.params?.id || req.params?.elementId;

        const elementService = getElementService();
        const element = await elementService.getElementV1({ elementId, userId });

        return res.status(200).json({ data: element });
    } catch (err) {
        return next(err);
    }
}

/**
 * PATCH /v1/elements/:id
 * Consolidates metadata update, favorite toggle, and atomic `cover_media_id` switch/clear.
 */
export async function updateElement(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const elementId = req.params?.id || req.params?.elementId;
        const rawBody = req.body && typeof req.body === "object" ? req.body : {};
        const parsed = validateSchema(UPDATE_ELEMENT_SCHEMA, rawBody, "body");
        const hasCoverMediaKey = Object.prototype.hasOwnProperty.call(rawBody, "cover_media_id");

        const elementService = getElementService();
        const element = await elementService.updateElementV1({
            elementId,
            userId,
            name: parsed.name,
            description: parsed.description,
            elementType: parsed.element_type,
            guidelines: parsed.guidelines,
            favorited: parsed.favorited,
            ...(hasCoverMediaKey ? { coverMediaId: parsed.cover_media_id ?? null } : {}),
        });

        return res.status(200).json({ data: element });
    } catch (err) {
        return next(err);
    }
}

/**
 * DELETE /v1/elements/:id
 */
export async function deleteElement(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const elementId = req.params?.id || req.params?.elementId;

        const elementService = getElementService();
        const receipt = await elementService.deleteElementV1({ elementId, userId });

        return res.status(200).json({ data: receipt });
    } catch (err) {
        return next(err);
    }
}

/**
 * POST /v1/elements/:id/media
 */
export async function addElementMedia(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const elementId = req.params?.id || req.params?.elementId;
        const parsed = validateSchema(ADD_ELEMENT_MEDIA_SCHEMA, req.body || {}, "body");

        const sources = [
            req.file ? "file" : null,
            parsed.media_id ? "media_id" : null,
            parsed.source_url ? "source_url" : null,
            parsed.base64 ? "base64" : null,
        ].filter(Boolean);

        if (sources.length === 0) {
            const err = new ValidationError(
                "invalid_parameter",
                "One of file, media_id, source_url, or base64 is required.",
                { statusCode: 400, context: { param: "media_id" } }
            );
            err.param = "media_id";
            throw err;
        }
        if (sources.length > 1) {
            const err = new ValidationError(
                "invalid_parameter",
                "Provide exactly one of file, media_id, source_url, or base64.",
                { statusCode: 400, context: { param: "media_id" } }
            );
            err.param = "media_id";
            throw err;
        }

        const source = req.file || parsed.source_url || parsed.base64 || null;
        const elementMediaService = getElementMediaService();
        const mediaItem = await elementMediaService.addMedia({
            elementId,
            userId,
            mediaId: parsed.media_id ?? null,
            source,
        });

        return res.status(201).json({ data: mediaItem });
    } catch (err) {
        return next(err);
    }
}

/**
 * DELETE /v1/elements/:id/media/:media_id
 */
export async function removeElementMedia(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const elementId = req.params?.id || req.params?.elementId;
        const mediaId = req.params?.media_id || req.params?.mediaId;

        const elementMediaService = getElementMediaService();
        const receipt = await elementMediaService.removeMedia({
            elementId,
            mediaId,
            userId,
        });

        return res.status(200).json({ data: receipt });
    } catch (err) {
        return next(err);
    }
}

/**
 * POST /v1/elements/:id/analyze
 */
export async function analyzeElement(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const elementId = req.params?.id || req.params?.elementId;
        const parsed = validateSchema(ANALYZE_ELEMENT_SCHEMA, req.body || {}, "body");

        const elementService = getElementService();
        const result = await elementService.analyzeElementV1({
            elementId,
            userId,
            elementType: parsed.element_type,
        });

        return res.status(200).json({ data: result });
    } catch (err) {
        return next(err);
    }
}
