/**
 * System 4: Media & Storage — Pure `/v1/media` Controller
 */
import { safePublicRouteError, validateSchema, z } from "#shared";
import { getMediaService } from "../services/serviceAccessor.js";

const createMediaJsonSchema = z
    .object({
        source_url: z.string().trim().min(1).optional(),
        base64: z.string().trim().min(1).optional(),
        project_id: z.string().trim().min(1).nullable().optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
        const hasUrl = Boolean(val.source_url);
        const hasBase64 = Boolean(val.base64);
        if (hasUrl && hasBase64) {
            ctx.addIssue({
                code: "custom",
                path: ["source_url"],
                message: "Provide either source_url or base64, not both.",
            });
        } else if (!hasUrl && !hasBase64) {
            ctx.addIssue({
                code: "custom",
                path: ["file"],
                message: "A file upload, source_url, or base64 payload is required.",
            });
        }
    });

const createMediaMultipartBodySchema = z.object({
    project_id: z.string().trim().min(1).nullable().optional(),
});

/**
 * GET /v1/media
 */
export async function listMedia(req, res, next) {
    try {
        const userId = req.user?.id;
        const query = req.query || {};
        const result = await getMediaService().listOwnedMedia({
            userId,
            projectId: query.project_id ?? null,
            mediaType: query.media_type ?? null,
            status: query.status ?? null,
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

/**
 * POST /v1/media
 * Accepts multipart `req.file` OR JSON `{ source_url | base64, project_id? }`.
 */
export async function createMedia(req, res, next) {
    try {
        const userId = req.user?.id;
        let source;
        let projectId = null;

        if (req.file) {
            const body = validateSchema(createMediaMultipartBodySchema, req.body || {}, "body");
            source = req.file;
            projectId = body.project_id ?? null;
        } else {
            const body = validateSchema(createMediaJsonSchema, req.body || {}, "body");
            source = body.source_url || body.base64;
            projectId = body.project_id ?? null;
        }

        const media = await getMediaService().uploadMedia({
            source,
            userId,
            projectId,
        });

        return res.status(201).json({ data: media });
    } catch (err) {
        return next(err);
    }
}

/**
 * GET /v1/media/:id
 */
export async function getMedia(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const media = await getMediaService().getOwnedMedia({ mediaId: id, userId });
        return res.status(200).json({ data: media });
    } catch (err) {
        return next(err);
    }
}

/**
 * DELETE /v1/media/:id
 */
export async function deleteMedia(req, res, next) {
    try {
        const { id } = req.params || {};
        const userId = req.user?.id;
        const result = await getMediaService().deleteOrphanMedia({ mediaId: id, userId });
        return res.status(200).json({ data: result });
    } catch (err) {
        return next(err);
    }
}

/**
 * Legacy compatibility handler (preserved until T6 gateway cutover).
 */
export async function handleGetMedia(req, res) {
    try {
        const { id } = req.params;
        const userId = req.user?.id;
        const media = await getMediaService().getOwnedMedia({ mediaId: id, userId });
        return res.json({ ok: true, media });
    } catch (err) {
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, errorCode, error: publicMessage });
    }
}
