import {
    AppError,
    ValidationError,
    createLogger,
    safePublicRouteError,
    validateSchema,
    z,
} from "#shared";
import { getCharacterService } from "../services/serviceAccessor.js";

const controllerLogger = createLogger("controller");

const HTTP_URL_SCHEMA = z
    .string()
    .trim()
    .min(1)
    .refine((val) => /^https?:\/\//i.test(val), {
        message: "Must be a valid http:// or https:// URL.",
    });

const CHARACTER_PROFILE_SCHEMA = z.object({
    archetype: z.string().trim().max(200).nullable().optional(),
    gender: z.string().trim().max(100).nullable().optional(),
    style: z.string().trim().max(200).nullable().optional(),
    traits: z.record(z.string(), z.unknown()).optional(),
    keywords: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    guidelines: z.array(z.string().trim().min(1).max(1000)).max(50).optional(),
});

const V1_CREATE_CHARACTER_SCHEMA = z.object({
    name: z.string().trim().min(1, "name is required").max(200),
    description: z.string().trim().max(5000).nullable().optional(),
    project_id: z.string().trim().min(1).nullable().optional(),
    favorited: z.boolean().optional(),
    profile: CHARACTER_PROFILE_SCHEMA.nullable().optional(),
    sheet_media_id: z.string().trim().min(1).nullable().optional(),
    source_url: HTTP_URL_SCHEMA.nullable().optional(),
    base64: z.string().trim().min(1).nullable().optional(),
});

const V1_UPDATE_CHARACTER_SCHEMA = z.object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(5000).nullable().optional(),
    favorited: z.boolean().optional(),
    profile: CHARACTER_PROFILE_SCHEMA.optional(),
});

const V1_ADD_CHARACTER_MEDIA_SCHEMA = z.object({
    role: z.enum(["sheet", "detail"]).default("detail"),
    media_id: z.string().trim().min(1).nullable().optional(),
    source_url: HTTP_URL_SCHEMA.nullable().optional(),
    base64: z.string().trim().min(1).nullable().optional(),
});

const V1_GENERATE_SHEET_SCHEMA = z.object({
    prompt: z.string().trim().max(5000).nullable().optional(),
    references: z.array(z.string().trim().min(1)).max(10).optional(),
    webhook_url: HTTP_URL_SCHEMA.nullable().optional(),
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

function normalizeCreateCharacterBody(rawBody = {}) {
    const body = rawBody && typeof rawBody === "object" ? { ...rawBody } : {};
    if (typeof body.favorited === "string") {
        body.favorited = parseOptionalBooleanParam(body.favorited, "favorited");
    }
    if (typeof body.profile === "string") {
        const trimmed = body.profile.trim();
        if (!trimmed) {
            body.profile = undefined;
        } else {
            try {
                body.profile = JSON.parse(trimmed);
            } catch {
                const err = new ValidationError("invalid_parameter", "profile must be valid JSON.", {
                    statusCode: 400,
                    context: { param: "profile" },
                });
                err.param = "profile";
                throw err;
            }
        }
    }
    return body;
}

/**
 * POST /api/characters/create & POST /api/characters
 * Creates character entity and either saves uploaded image or initiates AI sheet generation.
 */
export async function createCharacter(req, res) {
    try {
        const {
            project_id,
            projectId,
            name,
            prompt = "",
            references = []
        } = req.body || {};

        const targetProjectId = project_id || projectId;
        if (!targetProjectId) {
            return res.status(400).json({ ok: false, message: "project_id is required" });
        }

        const userId = req.user.id;
        const file = req.file;
        const imageUrl = req.body?.imageUrl;

        const characterService = getCharacterService();
        const result = await characterService.createCharacter({
            projectId: targetProjectId,
            userId,
            name,
            prompt,
            references,
            file,
            imageUrl,
        });

        return res.json({ ok: true, ...result });
    } catch (err) {
        controllerLogger.error({ err }, `createCharacter error: ${err?.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, errorCode, message: publicMessage });
    }
}

/**
 * POST /api/characters/:characterId/generate-sheet
 * Regenerates the 3-view turnaround sheet for an existing character.
 */
export async function generateCharacterSheet(req, res) {
    try {
        const { characterId } = req.params;
        const { prompt, references, project_id, projectId } = req.body || {};
        const userId = req.user.id;

        if (!characterId) {
            return res.status(400).json({ ok: false, message: "characterId is required" });
        }

        const characterService = getCharacterService();
        const result = await characterService.generateCharacterSheet({
            characterId,
            prompt,
            references,
            projectId: project_id || projectId,
            userId,
        });

        return res.json({ ok: true, ...result });
    } catch (err) {
        controllerLogger.error({ characterId: req.params?.characterId, err }, `generateCharacterSheet error: ${err?.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err, {
            statusCode: err?.statusCode || (err?.code === "INSUFFICIENT_CREDITS" ? 402 : 500),
        });
        return res.status(statusCode).json({ ok: false, errorCode, message: publicMessage });
    }
}

/**
 * POST /api/characters/generate-description
 * Generates an evocative character prompt using the AI Art Director.
 */
export async function generateCharacterDescription(req, res) {
    try {
        const { concept, archetype, style } = req.body || {};
        const userId = req.user?.id;
        const characterService = getCharacterService();
        const result = await characterService.generateDescription({ concept, archetype, style, userId });
        return res.json({ ok: true, ...result });
    } catch (err) {
        controllerLogger.error({ err }, `generateCharacterDescription error: ${err?.message}`);
        const rawStatus = Number(err?.statusCode);
        const statusCode = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
        const isServerFault = statusCode >= 500 || err?.category === "SERVER_FAULT";
        const clientCode = isServerFault ? "INTERNAL_ERROR" : (err?.code || "REQUEST_ERROR");
        const clientMessage = isServerFault
            ? "An unexpected error occurred. Please try again later."
            : (err?.safeMessage || err?.message || "Request failed");
        const traceId = req.headers?.["x-trace-id"] || req.headers?.["traceparent"] || undefined;
        return res.status(statusCode).json({
            ok: false,
            error: true,
            code: clientCode,
            category: err?.category || (isServerFault ? "SERVER_FAULT" : "USER_FAULT"),
            message: clientMessage,
            ...(traceId ? { traceId } : {}),
        });
    }
}

/**
 * PATCH /api/characters/:characterId
 * Dedicated API to update character fields (name, description, character_info, traits, etc.)
 */
export async function updateCharacter(req, res) {
    try {
        const { characterId } = req.params;
        const userId = req.user.id;
        const characterService = getCharacterService();
        const result = await characterService.updateCharacter({ characterId, updates: req.body, userId });
        return res.json({ ok: true, ...result });
    } catch (err) {
        controllerLogger.error({ characterId: req.params?.characterId, err }, `updateCharacter error: ${err.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, errorCode, message: publicMessage });
    }
}

/**
 * DELETE /api/characters/:characterId
 * Directly removes standalone character entity and safely reaps unreferenced media.
 */
export async function deleteCharacter(req, res) {
    try {
        const { characterId } = req.params;
        const userId = req.user.id;
        const characterService = getCharacterService();
        const result = await characterService.deleteCharacter({ characterId, userId });
        return res.json({ ok: true, ...result });
    } catch (err) {
        controllerLogger.error({ characterId: req.params?.characterId, err }, `deleteCharacter error: ${err.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, errorCode, message: publicMessage });
    }
}

/**
 * POST /api/characters/:characterId/media
 * Attaches a detail reference image to character (multipart file, dataUrl, or mediaId).
 */
export async function addMediaToCharacter(req, res) {
    try {
        const { characterId } = req.params;
        const mediaId = req.body?.mediaId || req.body?.workflowId || req.body?.workflow_id;
        const imageUrl = req.body?.imageUrl;
        const projectId = req.body?.projectId || req.body?.project_id || req.query?.projectId || req.query?.project_id;
        const userId = req.user.id;
        const file = req.file;

        const characterService = getCharacterService();
        const result = await characterService.addMediaToCharacter({
            characterId,
            mediaId,
            imageUrl,
            file,
            projectId,
            userId,
        });
        return res.json({ ok: true, ...result });
    } catch (err) {
        controllerLogger.error({ characterId: req.params?.characterId, err }, `addMediaToCharacter error: ${err.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, errorCode, message: publicMessage });
    }
}

/**
 * DELETE /api/characters/:characterId/media/:mediaId
 * Removes a detail reference image from character.
 */
export async function removeMediaFromCharacter(req, res) {
    try {
        const { characterId, mediaId: paramMediaId } = req.params;
        const mediaId = paramMediaId || req.body?.mediaId;
        const userId = req.user.id;
        const characterService = getCharacterService();
        const result = await characterService.removeMediaFromCharacter({ characterId, mediaId, userId });
        return res.json({ ok: true, ...result });
    } catch (err) {
        controllerLogger.error({ characterId: req.params?.characterId, mediaId: req.params?.mediaId, err }, `removeMediaFromCharacter error: ${err.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, errorCode, message: publicMessage });
    }
}

/**
 * POST /api/characters/:characterId/sheet-media
 * Sets or replaces turnaround body sheet media (multipart file, dataUrl, or mediaId).
 */
export async function setCharacterSheetMedia(req, res) {
    try {
        const { characterId } = req.params;
        const mediaId = req.body?.mediaId || req.body?.workflowId || req.body?.workflow_id;
        const imageUrl = req.body?.imageUrl;
        const projectId = req.body?.projectId || req.body?.project_id || req.query?.projectId || req.query?.project_id;
        const userId = req.user.id;
        const file = req.file;

        const characterService = getCharacterService();
        const result = await characterService.setCharacterSheetMedia({
            characterId,
            mediaId,
            imageUrl,
            file,
            projectId,
            userId,
        });
        return res.json({ ok: true, ...result });
    } catch (err) {
        controllerLogger.error({ characterId: req.params?.characterId, err }, `setCharacterSheetMedia error: ${err.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, errorCode, message: publicMessage });
    }
}

/**
 * POST /api/characters/:characterId/upload
 * Unified upload endpoint for character media (sheet or detail).
 */
export async function uploadCharacterMedia(req, res) {
    try {
        const { characterId } = req.params;
        const type = req.body?.type || req.query?.type || "sheet";
        const projectId = req.body?.projectId || req.body?.project_id || req.query?.projectId || req.query?.project_id;
        const userId = req.user.id;
        const file = req.file;
        const imageUrl = req.body?.imageUrl;
        const mediaId = req.body?.mediaId || req.body?.workflowId || req.body?.workflow_id;

        const characterService = getCharacterService();
        const result = type === "detail"
            ? await characterService.addMediaToCharacter({ characterId, mediaId, imageUrl, file, projectId, userId })
            : await characterService.setCharacterSheetMedia({ characterId, mediaId, imageUrl, file, projectId, userId });

        return res.json({ ok: true, ...result });
    } catch (err) {
        controllerLogger.error({ characterId: req.params?.characterId, err }, `uploadCharacterMedia error: ${err.message}`);
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, errorCode, message: publicMessage });
    }
}

// ─── /v1/characters Headless API Handlers ─────────────────────────────────────

/**
 * GET /v1/characters
 */
export async function v1ListCharacters(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const query = req.query || {};
        const projectId =
            typeof query.project_id === "string" && query.project_id.trim()
                ? query.project_id.trim()
                : null;
        const favorited = parseOptionalBooleanParam(query.favorited, "favorited");

        const characterService = getCharacterService();
        const result = await characterService.listCharacters({
            userId,
            projectId,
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
 * POST /v1/characters
 * Pure sync CRUD — ZERO automatic AI sheet generation or billing side-effects.
 */
export async function v1CreateCharacter(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const normalizedBody = normalizeCreateCharacterBody(req.body);
        const parsed = validateSchema(V1_CREATE_CHARACTER_SCHEMA, normalizedBody, "body");

        const sources = [
            req.file ? "file" : null,
            parsed.sheet_media_id ? "sheet_media_id" : null,
            parsed.source_url ? "source_url" : null,
            parsed.base64 ? "base64" : null,
        ].filter(Boolean);

        if (sources.length > 1) {
            const err = new ValidationError(
                "invalid_parameter",
                "Provide at most one of file, sheet_media_id, source_url, or base64.",
                { statusCode: 400, context: { param: "sheet_media_id" } }
            );
            err.param = "sheet_media_id";
            throw err;
        }

        const source = req.file || parsed.source_url || parsed.base64 || null;
        const characterService = getCharacterService();
        const character = await characterService.createCharacterV1({
            userId,
            name: parsed.name,
            description: parsed.description ?? null,
            projectId: parsed.project_id ?? null,
            profile: parsed.profile ?? null,
            favorited: parsed.favorited ?? false,
            sheetMediaId: parsed.sheet_media_id ?? null,
            source,
        });

        return res.status(201).json({ data: character });
    } catch (err) {
        return next(err);
    }
}

/**
 * GET /v1/characters/:id
 */
export async function v1GetCharacter(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const characterId = req.params?.id || req.params?.characterId;

        const characterService = getCharacterService();
        const character = await characterService.getCharacterV1({ characterId, userId });

        return res.status(200).json({ data: character });
    } catch (err) {
        return next(err);
    }
}

/**
 * PATCH /v1/characters/:id
 */
export async function v1UpdateCharacter(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const characterId = req.params?.id || req.params?.characterId;
        const parsed = validateSchema(V1_UPDATE_CHARACTER_SCHEMA, req.body || {}, "body");

        const characterService = getCharacterService();
        const character = await characterService.updateCharacterV1({
            characterId,
            userId,
            name: parsed.name,
            description: parsed.description,
            favorited: parsed.favorited,
            profile: parsed.profile,
        });

        return res.status(200).json({ data: character });
    } catch (err) {
        return next(err);
    }
}

/**
 * DELETE /v1/characters/:id
 */
export async function v1DeleteCharacter(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const characterId = req.params?.id || req.params?.characterId;

        const characterService = getCharacterService();
        const receipt = await characterService.deleteCharacterV1({ characterId, userId });

        return res.status(200).json({ data: receipt });
    } catch (err) {
        return next(err);
    }
}

/**
 * POST /v1/characters/:id/media
 */
export async function v1AddCharacterMedia(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const characterId = req.params?.id || req.params?.characterId;
        const parsed = validateSchema(V1_ADD_CHARACTER_MEDIA_SCHEMA, req.body || {}, "body");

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
        const characterService = getCharacterService();
        const mediaItem = await characterService.addMediaV1({
            characterId,
            userId,
            mediaId: parsed.media_id ?? null,
            source,
            role: parsed.role,
        });

        return res.status(201).json({ data: mediaItem });
    } catch (err) {
        return next(err);
    }
}

/**
 * DELETE /v1/characters/:id/media/:media_id
 */
export async function v1RemoveCharacterMedia(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const characterId = req.params?.id || req.params?.characterId;
        const mediaId = req.params?.media_id || req.params?.mediaId;

        const characterService = getCharacterService();
        const receipt = await characterService.removeMediaV1({
            characterId,
            mediaId,
            userId,
        });

        return res.status(200).json({ data: receipt });
    } catch (err) {
        return next(err);
    }
}

/**
 * POST /v1/characters/:id/generate-sheet
 */
export async function v1GenerateCharacterSheet(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const characterId = req.params?.id || req.params?.characterId;
        const parsed = validateSchema(V1_GENERATE_SHEET_SCHEMA, req.body || {}, "body");

        const characterService = getCharacterService();
        const receipt = await characterService.generateCharacterSheetV1({
            characterId,
            userId,
            prompt: parsed.prompt ?? undefined,
            references: parsed.references ?? [],
            webhookUrl: parsed.webhook_url ?? null,
        });

        return res.status(202).json({ data: receipt });
    } catch (err) {
        return next(err);
    }
}
