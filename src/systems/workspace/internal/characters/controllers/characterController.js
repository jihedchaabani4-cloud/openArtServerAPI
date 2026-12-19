/**
 * System 4: Media & Storage — Characters `/v1/characters` Controller
 */
import {
    AppError,
    ValidationError,
    validateSchema,
    z,
} from "#shared";
import { getCharacterService } from "../services/serviceAccessor.js";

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

const CREATE_CHARACTER_SCHEMA = z.object({
    name: z.string().trim().min(1, "name is required").max(200),
    description: z.string().trim().max(5000).nullable().optional(),
    project_id: z.string().trim().min(1).nullable().optional(),
    favorited: z.boolean().optional(),
    profile: CHARACTER_PROFILE_SCHEMA.nullable().optional(),
    sheet_media_id: z.string().trim().min(1).nullable().optional(),
    source_url: HTTP_URL_SCHEMA.nullable().optional(),
    base64: z.string().trim().min(1).nullable().optional(),
});

const UPDATE_CHARACTER_SCHEMA = z.object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(5000).nullable().optional(),
    favorited: z.boolean().optional(),
    profile: CHARACTER_PROFILE_SCHEMA.optional(),
});

const ADD_CHARACTER_MEDIA_SCHEMA = z.object({
    role: z.enum(["sheet", "detail"]).default("detail"),
    media_id: z.string().trim().min(1).nullable().optional(),
    source_url: HTTP_URL_SCHEMA.nullable().optional(),
    base64: z.string().trim().min(1).nullable().optional(),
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
 * GET /v1/characters
 */
export async function listCharacters(req, res, next) {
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
 * Pure sync CRUD — ZERO AI sheet generation or queue side-effects.
 */
export async function createCharacter(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const normalizedBody = normalizeCreateCharacterBody(req.body);
        const parsed = validateSchema(CREATE_CHARACTER_SCHEMA, normalizedBody, "body");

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
export async function getCharacter(req, res, next) {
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
export async function updateCharacter(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const characterId = req.params?.id || req.params?.characterId;
        const parsed = validateSchema(UPDATE_CHARACTER_SCHEMA, req.body || {}, "body");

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
export async function deleteCharacter(req, res, next) {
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
export async function addCharacterMedia(req, res, next) {
    try {
        const userId = requireAuthenticatedUserId(req);
        const characterId = req.params?.id || req.params?.characterId;
        const parsed = validateSchema(ADD_CHARACTER_MEDIA_SCHEMA, req.body || {}, "body");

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
export async function removeCharacterMedia(req, res, next) {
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
