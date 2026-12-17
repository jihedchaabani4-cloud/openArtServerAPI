/**
 * elementController
 * HTTP adapter for the standalone Element Reference System.
 * All business logic lives in ElementService / ElementMediaService.
 */

import { randomUUID } from "node:crypto";
import { getElementService, getElementMediaService } from "../services/serviceAccessor.js";
import {
    AppError,
    ValidationError,
    createLogger,
    safePublicRouteError,
    validateSchema,
    z,
} from "#shared";

const elementLogger = createLogger("elements:controller");
const SERVER_FAULT_PUBLIC_MESSAGE = "An unexpected error occurred. Please try again later.";

const HTTP_URL_SCHEMA = z
    .string()
    .trim()
    .min(1)
    .refine((val) => /^https?:\/\//i.test(val), {
        message: "Must be a valid http:// or https:// URL.",
    });

const V1_CREATE_ELEMENT_SCHEMA = z.object({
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

const V1_UPDATE_ELEMENT_SCHEMA = z.object({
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

const V1_ADD_ELEMENT_MEDIA_SCHEMA = z.object({
    media_id: z.string().trim().min(1).nullable().optional(),
    source_url: HTTP_URL_SCHEMA.nullable().optional(),
    base64: z.string().trim().min(1).nullable().optional(),
});

const V1_ANALYZE_ELEMENT_SCHEMA = z.object({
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

// ─── Logging & error response helpers ─────────────────────────────────────────

function structuredLog({ traceId, operation, durationMs, status, errorCode, message } = {}) {
    const entry = {
        traceId:    traceId || randomUUID(),
        operation,
        durationMs: durationMs ?? null,
        status,
    };
    if (errorCode !== undefined) entry.errorCode = errorCode;
    if (message   !== undefined) entry.message   = message;
    return entry;
}

function logOk(traceId, operation, start) {
    elementLogger.info(structuredLog({ traceId, operation, durationMs: Date.now() - start, status: "success" }), `${operation} ok`);
}

function resolveErrorStatusCode(err) {
    const raw = err?.statusCode;
    const isValidHttpErr = Number.isInteger(raw) && raw >= 400 && raw <= 599;
    if (err?.category === "SERVER_FAULT") {
        return isValidHttpErr && raw >= 500 ? raw : 500;
    }
    return isValidHttpErr ? raw : 500;
}

function logErr(traceId, operation, start, err) {
    const statusCode = resolveErrorStatusCode(err);
    elementLogger.error(structuredLog({ traceId, operation, durationMs: Date.now() - start, status: "error", errorCode: statusCode, message: err?.message }), `${operation} error`);
    return statusCode;
}

function sendElementError(res, traceId, operation, start, err) {
    const statusCode = logErr(traceId, operation, start, err);
    const { errorCode, publicMessage } = safePublicRouteError(err, { statusCode });
    const isServerFault = statusCode >= 500 || err?.category === "SERVER_FAULT";
    const clientCode = isServerFault
        ? "INTERNAL_ERROR"
        : (err?.code || errorCode || "REQUEST_ERROR");
    const clientMessage = isServerFault ? SERVER_FAULT_PUBLIC_MESSAGE : publicMessage;

    return res.status(statusCode).json({
        error: true,
        code: clientCode,
        category: isServerFault ? "SERVER_FAULT" : (err?.category || "USER_FAULT"),
        message: clientMessage,
        traceId,
    });
}

// ─── POST /api/v2/elements ────────────────────────────────────────────────────

/** Create a new standalone Element. Body: { name, description?, projectId, tags? } */
export async function createElement(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "POST /api/v2/elements";

    try {
        const body = req.body || {};
        const { name, description, tags, element_type, type, images, imageUrls, sourceImages } = body;
        const projectId = body.projectId || body.project_id;
        const userId = req.user?.id;

        const elementService = getElementService();
        const result = await elementService.createElement({
            name,
            description,
            projectId,
            tags,
            userId,
            element_type,
            type,
            images,
            imageUrls,
            sourceImages,
        });

        logOk(traceId, op, start);
        return res.status(201).json({ status: "created", ...result });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── GET /api/v2/elements/project/:projectId ──────────────────────────────────

/** List all Elements for a project. */
export async function listProjectElements(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "GET /api/v2/elements/project/:projectId";

    try {
        const userId = req.user?.id;
        const elementService = getElementService();
        const elements = await elementService.listProjectElements(req.params.projectId, { userId });

        logOk(traceId, op, start);
        return res.json({ status: "success", count: elements.length, elements });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── GET /api/v2/elements/:id ─────────────────────────────────────────────────

/** Retrieve full Element details with all reference images. */
export async function getElementById(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "GET /api/v2/elements/:id";

    try {
        const userId = req.user?.id;
        const elementService = getElementService();
        const element = await elementService.getElementById(req.params.id, { userId });

        if (!element) {
            elementLogger.warn(structuredLog({ traceId, operation: op, durationMs: Date.now() - start, status: "not_found", errorCode: 404 }), "Element not found");
            return res.status(404).json({ error: true, message: `Element not found: ${req.params.id}` });
        }

        logOk(traceId, op, start);
        return res.json({ status: "success", element });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── PATCH /api/v2/elements/:id ───────────────────────────────────────────────

/** Partial update — only provided fields are written. */
export async function updateElement(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "PATCH /api/v2/elements/:id";

    try {
        const userId = req.user?.id;
        const elementService = getElementService();
        const updated = await elementService.updateElement(req.params.id, req.body || {}, userId);

        logOk(traceId, op, start);
        return res.json({ status: "success", element: updated });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── PATCH /api/v2/elements/:id/like ─────────────────────────────────────────

/** Standalone Element favorite toggle writing directly to `element.is_favorited`. */
export async function toggleElementLike(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "PATCH /api/v2/elements/:id/like";

    try {
        const body = req.body || {};
        const favorited = body.is_favorited !== undefined
            ? body.is_favorited
            : body.favorited;
        const userId = req.user?.id;
        const elementService = getElementService();
        const updated = await elementService.toggleLike({
            elementId: req.params.id,
            favorited,
            userId,
        });

        logOk(traceId, op, start);
        return res.json({
            status: "success",
            ok: true,
            id: updated.id,
            is_favorited: Boolean(updated.is_favorited),
            favorited: Boolean(updated.is_favorited),
            element: updated,
        });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── PATCH /api/v2/elements/:id/cover ────────────────────────────────────────

/** Standalone Element cover update calling `elementService.setElementCover` (or clearing when null). */
export async function setElementCover(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "PATCH /api/v2/elements/:id/cover";

    try {
        const body = req.body || {};
        const mediaId =
            body.mediaId !== undefined
                ? body.mediaId
                : body.media_id !== undefined
                    ? body.media_id
                    : body.cover_media_id !== undefined
                        ? body.cover_media_id
                        : body.coverMediaId;
        const userId = req.user?.id;
        const elementService = getElementService();
        const updated = await elementService.setElementCover({
            elementId: req.params.id,
            mediaId,
            userId,
        });

        logOk(traceId, op, start);
        return res.json({
            status: "success",
            ok: true,
            id: updated.id || req.params.id,
            element: updated,
            cover_media_id: updated.cover_media_id ?? null,
            cover_media_url: updated.cover_media_url ?? null,
        });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── DELETE /api/v2/elements/:id ─────────────────────────────────────────────

/** Directly delete a standalone Element and safely reap unreferenced media. */
export async function deleteElement(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "DELETE /api/v2/elements/:id";

    try {
        const elementService = getElementService();
        const result = await elementService.deleteElement(req.params.id, req.user?.id);

        logOk(traceId, op, start);
        return res.json({
            status: "success",
            deleted: true,
            id: result?.elementId || req.params.id,
            unlinkedMediaCount: result?.unlinkedMediaCount ?? 0,
            deletedOrphanCount: result?.deletedOrphanCount ?? 0,
        });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── POST /api/v2/elements/:id/images ────────────────────────────────────────

/** Add a single reference image (URL, file upload, or mediaId) to an element. */
export async function addImageToElement(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "POST /api/v2/elements/:id/images";

    try {
        const body = req.body || {};
        const imageUrl = body.imageUrl;
        const mediaId = body.mediaId || body.workflowId || body.workflow_id;
        const projectId = body.projectId || body.project_id;
        const userId = req.user?.id;
        const file   = req.file;

        const elementMediaService = getElementMediaService();
        const result = await elementMediaService.addReferenceMedia({
            elementId: req.params.id, imageUrl, file, mediaId, projectId, userId,
        });

        logOk(traceId, op, start);
        return res.status(201).json({ status: "created", media: result.media });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── DELETE /api/v2/elements/:id/images/:mediaId ─────────────────────────────

/** Remove a single reference image from an element. */
export async function removeImageFromElement(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "DELETE /api/v2/elements/:id/images/:mediaId";

    try {
        const { id, mediaId } = req.params;
        const userId = req.user?.id;

        const elementMediaService = getElementMediaService();
        const result = await elementMediaService.removeReferenceMedia({ elementId: id, mediaId, userId });

        logOk(traceId, op, start);
        return res.json({ status: "success", ...result });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── POST /api/v2/elements/analyze ───────────────────────────────────────────

/** Trigger Vision AI analysis for an element (accepts `elementId` or legacy `workflowId`). */
export async function analyzeElement(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "POST /api/v2/elements/analyze";

    try {
        const body = req.body || {};
        const { projectId, workflowId, workflow_id, elementId, element_id, imageUrls = [], elementName, elementType } = body;
        const resolvedElementId = elementId || element_id || workflowId || workflow_id || null;
        const userId = req.user?.id;

        const elementService = getElementService();
        const result = await elementService.analyzeElement({
            projectId: projectId || body.project_id,
            elementId: resolvedElementId,
            workflowId: workflowId || workflow_id,
            imageUrls,
            elementName,
            elementType,
            userId,
        });

        logOk(traceId, op, start);
        return res.json({ status: "success", ...result });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── POST /api/v2/elements/build-prompt ──────────────────────────────────────

/** Resolve @ElementName tokens and build generation prompt payload. */
export async function buildPrompt(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "POST /api/v2/elements/build-prompt";

    try {
        const { userPrompt, elements = [], elementIds = [], projectId } = req.body || {};
        const elementService = getElementService();
        const payload = await elementService.buildPromptPayload({ userPrompt, elements, elementIds, projectId });

        logOk(traceId, op, start);
        return res.json({ status: "success", ...payload });
    } catch (err) {
        return sendElementError(res, traceId, op, start, err);
    }
}

// ─── /v1/elements Headless API Handlers ───────────────────────────────────────

/**
 * GET /v1/elements
 */
export async function v1ListElements(req, res, next) {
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
export async function v1CreateElement(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const parsed = validateSchema(V1_CREATE_ELEMENT_SCHEMA, req.body || {}, "body");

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
export async function v1GetElement(req, res, next) {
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
export async function v1UpdateElement(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const elementId = req.params?.id || req.params?.elementId;
        const rawBody = req.body && typeof req.body === "object" ? req.body : {};
        const parsed = validateSchema(V1_UPDATE_ELEMENT_SCHEMA, rawBody, "body");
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
export async function v1DeleteElement(req, res, next) {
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
export async function v1AddElementMedia(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const elementId = req.params?.id || req.params?.elementId;
        const parsed = validateSchema(V1_ADD_ELEMENT_MEDIA_SCHEMA, req.body || {}, "body");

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
export async function v1RemoveElementMedia(req, res, next) {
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
export async function v1AnalyzeElement(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const elementId = req.params?.id || req.params?.elementId;
        const parsed = validateSchema(V1_ANALYZE_ELEMENT_SCHEMA, req.body || {}, "body");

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
