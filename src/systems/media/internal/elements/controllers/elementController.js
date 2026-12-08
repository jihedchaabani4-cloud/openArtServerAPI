/**
 * elementController
 * HTTP adapter for the standalone Element Reference System.
 * All business logic lives in ElementService / ElementMediaService.
 */

import { randomUUID } from "node:crypto";
import { getElementService, getElementMediaService } from "../services/serviceAccessor.js";
import { createLogger, safePublicRouteError } from "#shared";

const elementLogger = createLogger("elements:controller");
const SERVER_FAULT_PUBLIC_MESSAGE = "An unexpected error occurred. Please try again later.";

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

// ─── PATCH /api/v2/elements/:id/primary-media ────────────────────────────────

/** Standalone Element cover update calling `elementMedia.setPrimaryMedia` (or clearing when null). */
export async function setElementPrimaryMedia(req, res) {
    const traceId = randomUUID();
    const start   = Date.now();
    const op      = "PATCH /api/v2/elements/:id/primary-media";

    try {
        const body = req.body || {};
        const mediaId =
            body.mediaId !== undefined
                ? body.mediaId
                : body.media_id !== undefined
                    ? body.media_id
                    : body.primaryMediaId !== undefined
                        ? body.primaryMediaId
                        : body.primary_media_id !== undefined
                            ? body.primary_media_id
                            : body.coverMediaId;
        const userId = req.user?.id;
        const elementService = getElementService();
        const updated = await elementService.setPrimaryMedia({
            elementId: req.params.id,
            mediaId,
            userId,
        });

        logOk(traceId, op, start);
        return res.json({
            status: "success",
            ok: true,
            element: updated,
            primary_media_id: updated.primary_media_id ?? null,
            primary_media_url: updated.primary_media_url ?? null,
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
