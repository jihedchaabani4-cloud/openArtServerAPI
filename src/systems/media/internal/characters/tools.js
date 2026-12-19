/**
 * Characters Peer Module — Internal Black-Box Entrypoint
 *
 * Pure, HTTP/Express-free domain tools, repositories, services, upload policies,
 * DTO helpers, and typed errors for standalone characters (`public.character`,
 * `public.character_media`).
 */

import * as identityTools from "#identity/tools";
import { getMediaRepository, isCompletedHttpMedia } from "../media/tools.js";
import {
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
} from "./policies.js";
import { CharacterRepository, characterRepository } from "./db/CharacterRepository.js";
import { CharacterMediaRepository, characterMediaRepository } from "./db/CharacterMediaRepository.js";
import { CharacterService } from "./services/CharacterService.js";
import { CharacterMediaService } from "./services/CharacterMediaService.js";
import {
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
    toV1CharacterMediaItem,
    toV1CharacterDto,
} from "./services/characterMediaDto.js";
import { setCharacterServices, getCharacterService } from "./services/serviceAccessor.js";
import {
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
} from "./errors.js";

export function configureCharacters(services = {}) {
    setCharacterServices(services);
}

function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}

function resolveCharacterService(override = null) {
    const svc = override || getCharacterService();
    if (!svc) {
        throw new CharactersError(
            "CHARACTERS_CONFIGURATION_ERROR",
            "CharacterService is not configured. Call configureCharacters({ characterService }) or pass characterService.",
            {
                type: "PROGRAMMER",
                category: "SERVER_FAULT",
                statusCode: 500,
            }
        );
    }
    return svc;
}

/**
 * Creates a standalone character in a project using plain DTO parameters.
 *
 * @param {object} input
 * @param {string} input.projectId
 * @param {string} input.userId
 * @param {string} [input.name=""]
 * @param {string} [input.description=""]
 * @param {object} [input.traits={}]
 * @param {object|null} [input.file=null]
 * @param {string|null} [input.mediaId=null]
 * @param {string|null} [input.imageUrl=null]
 * @param {string} [input.prompt=""]
 * @param {Array<string>} [input.references=[]]
 * @param {object|null} [input.characterService=null]
 * @returns {Promise<object>}
 */
export async function createCharacter({
    projectId,
    userId,
    name = "",
    description = "",
    traits = {},
    file = null,
    mediaId = null,
    imageUrl = null,
    prompt = "",
    references = [],
    characterService = null,
} = {}) {
    if (!isNonEmptyString(projectId)) {
        throw new CharactersValidationError("projectId is required to create a character", {
            field: "projectId",
        });
    }
    if (!isNonEmptyString(userId)) {
        throw new CharactersValidationError("userId is required to create a character", {
            field: "userId",
        });
    }
    if (traits !== undefined && traits !== null && (typeof traits !== "object" || Array.isArray(traits))) {
        throw new CharactersValidationError("traits must be a plain object", {
            field: "traits",
        });
    }

    const normalizedMediaId = isNonEmptyString(mediaId) ? mediaId.trim() : null;
    const svc = resolveCharacterService(characterService);
    return await svc.createCharacter({
        projectId,
        userId,
        name,
        prompt,
        description,
        traits: traits || {},
        file,
        mediaId: normalizedMediaId,
        imageUrl,
        references,
    });
}

function getMediaRepositorySafe(override = null) {
    if (override) return override;
    try {
        return getMediaRepository();
    } catch {
        return null;
    }
}

async function resolveMissingMediaRecords(rows = [], mediaRepository = null) {
    const missingIds = new Set();
    for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        const embedded = Array.isArray(row.media) ? row.media[0] : row.media;
        if (row.url !== undefined || row.status !== undefined || embedded?.url !== undefined || embedded?.status !== undefined) {
            continue;
        }
        const mId = row.media_id || row.mediaId || row.id;
        if (mId) missingIds.add(mId);
    }

    const mediaById = new Map();
    if (missingIds.size === 0) return mediaById;

    const repo = getMediaRepositorySafe(mediaRepository);
    if (!repo) return mediaById;

    const idList = [...missingIds];
    if (typeof repo.findByIds === "function") {
        const fetched = await repo.findByIds(idList).catch(() => []);
        for (const record of Array.isArray(fetched) ? fetched : []) {
            if (record?.id) mediaById.set(record.id, record);
        }
        return mediaById;
    }

    if (typeof repo.findById === "function") {
        for (const id of idList) {
            const record = await repo.findById(id).catch(() => null);
            if (record?.id) mediaById.set(record.id, record);
            else if (record) mediaById.set(id, { id, ...record });
        }
    }

    return mediaById;
}

function toCharacterDto(char, formattedMedia = []) {
    const {
        is_primary: _isPrimarySnake,
        isPrimary: _isPrimaryCamel,
        primary_media_id: _primaryMediaIdSnake,
        primaryMediaId: _primaryMediaIdCamel,
        primary_media_url: _primaryMediaUrlSnake,
        primaryMediaUrl: _primaryMediaUrlCamel,
        ...cleanChar
    } = char;
    const { sheetMediaId, sheetMediaUrl } = resolveCharacterSheetMedia(formattedMedia);

    return {
        ...cleanChar,
        sheet_media_id: sheetMediaId,
        sheetMediaId,
        sheet_media_url: sheetMediaUrl,
        sheetMediaUrl,
        media: formattedMedia,
    };
}

/**
 * Retrieves a single hydrated Character DTO with linked `character_media` formatted by role
 * and resolved `sheet_media_id`/`sheet_media_url` (zero `is_primary` / `primary_media_*`).
 * Returns `null` when the character does not exist.
 *
 * @param {object} input
 * @param {string} input.characterId
 * @param {string|null} [input.userId=null]
 * @param {object|null} [input.characterRepository=null]
 * @param {object|null} [input.characterMediaRepository=null]
 * @param {object|null} [input.mediaRepository=null]
 * @returns {Promise<object|null>}
 */
export async function getCharacterById({
    characterId,
    userId = null,
    characterRepository: charRepoOverride = null,
    characterMediaRepository: charMediaRepoOverride = null,
    mediaRepository = null,
} = {}) {
    if (!isNonEmptyString(characterId)) {
        throw new CharactersValidationError("characterId is required to retrieve a character", {
            field: "characterId",
        });
    }

    if (userId) {
        await identityTools.assertOwns("character", characterId, userId);
    }

    const charRepo = charRepoOverride || characterRepository;
    const char =
        typeof charRepo?.findByCharacterId === "function"
            ? await charRepo.findByCharacterId(characterId)
            : typeof charRepo?.findById === "function"
                ? await charRepo.findById(characterId)
                : null;

    if (!char) return null;

    const resolvedCharId = char.id || characterId;
    const charMediaRepo = charMediaRepoOverride || characterMediaRepository;
    const rawRows =
        typeof charMediaRepo?.findByCharacter === "function"
            ? (await charMediaRepo.findByCharacter(resolvedCharId)) || []
            : [];

    const rows = Array.isArray(rawRows) ? rawRows.filter(Boolean) : [];
    const mediaById = await resolveMissingMediaRecords(rows, mediaRepository);
    const formattedMedia = rows.map((row) => {
        const mId = row.media_id || row.mediaId || row.id || null;
        return formatCharacterMediaItem({
            row,
            mediaRecord: mId ? mediaById.get(mId) || null : null,
            characterId: resolvedCharId,
            projectId: char.project_id || null,
        });
    });

    return toCharacterDto(char, formattedMedia);
}

/**
 * Lists all characters belonging to a project as hydrated Character DTOs
 * (using `formatCharacterMediaItem` and `resolveCharacterSheetMedia`, zero `is_primary`).
 *
 * @param {object} input
 * @param {string} input.projectId
 * @param {string|null} [input.userId=null]
 * @param {object|null} [input.characterRepository=null]
 * @param {object|null} [input.characterMediaRepository=null]
 * @param {object|null} [input.mediaRepository=null]
 * @returns {Promise<Array<object>>}
 */
export async function listProjectCharacters({
    projectId,
    userId = null,
    characterRepository: charRepoOverride = null,
    characterMediaRepository: charMediaRepoOverride = null,
    mediaRepository = null,
} = {}) {
    if (!isNonEmptyString(projectId)) {
        throw new CharactersValidationError("projectId is required to list project characters", {
            field: "projectId",
        });
    }

    if (userId) {
        await identityTools.assertOwns("project", projectId, userId);
    }

    const charRepo = charRepoOverride || characterRepository;
    const rawChars =
        typeof charRepo?.findByProject === "function"
            ? (await charRepo.findByProject(projectId)) || []
            : [];
    const chars = Array.isArray(rawChars) ? rawChars.filter(Boolean) : [];
    if (chars.length === 0) return [];

    const charMediaRepo = charMediaRepoOverride || characterMediaRepository;
    const characterIds = chars.map((c) => c.id).filter(Boolean);

    let allMediaRows = [];
    if (characterIds.length > 0 && typeof charMediaRepo?.findByCharacterIds === "function") {
        const fetched = (await charMediaRepo.findByCharacterIds(characterIds)) || [];
        allMediaRows = Array.isArray(fetched) ? fetched.filter(Boolean) : [];
    } else if (typeof charMediaRepo?.findByCharacter === "function") {
        for (const char of chars) {
            if (!char.id) continue;
            const fetched = (await charMediaRepo.findByCharacter(char.id)) || [];
            if (Array.isArray(fetched)) {
                for (const row of fetched) {
                    if (!row) continue;
                    allMediaRows.push(
                        row.character_id || row.characterId
                            ? row
                            : { ...row, character_id: char.id }
                    );
                }
            }
        }
    }

    const mediaById = await resolveMissingMediaRecords(allMediaRows, mediaRepository);
    const mediaByCharId = new Map();
    for (const row of allMediaRows) {
        const cId = row.character_id || row.characterId;
        if (!cId) continue;
        const mId = row.media_id || row.mediaId || row.id || null;
        if (!mediaByCharId.has(cId)) mediaByCharId.set(cId, []);
        mediaByCharId.get(cId).push(
            formatCharacterMediaItem({
                row,
                mediaRecord: mId ? mediaById.get(mId) || null : null,
                characterId: cId,
                projectId,
            })
        );
    }

    return chars.map((char) => toCharacterDto(char, mediaByCharId.get(char.id) || []));
}

/**
 * Updates character profile fields through a validated DTO contract.
 *
 * @param {object} input
 * @param {string} input.characterId
 * @param {string} input.userId
 * @param {object} [input.updates={}]
 * @param {object|null} [input.characterService=null]
 * @returns {Promise<object>}
 */
export async function updateCharacter({
    characterId,
    userId,
    updates = {},
    characterService = null,
} = {}) {
    if (!isNonEmptyString(characterId)) {
        throw new CharactersValidationError("characterId is required to update a character", {
            field: "characterId",
        });
    }
    if (!isNonEmptyString(userId)) {
        throw new CharactersValidationError("userId is required to update a character", {
            field: "userId",
        });
    }
    if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
        throw new CharactersValidationError("updates must be a plain object", {
            field: "updates",
        });
    }

    const svc = resolveCharacterService(characterService);
    return await svc.updateCharacter({ characterId, updates, userId });
}

/**
 * Deletes a standalone character and unlinks/reaps orphan media safely.
 *
 * @param {object} input
 * @param {string} input.characterId
 * @param {string} input.userId
 * @param {object|null} [input.characterService=null]
 * @returns {Promise<object>}
 */
export async function deleteCharacter({
    characterId,
    userId,
    characterService = null,
} = {}) {
    if (!isNonEmptyString(characterId)) {
        throw new CharactersValidationError("characterId is required to delete a character", {
            field: "characterId",
        });
    }
    if (!isNonEmptyString(userId)) {
        throw new CharactersValidationError("userId is required to delete a character", {
            field: "userId",
        });
    }

    const svc = resolveCharacterService(characterService);
    return await svc.deleteCharacter({ characterId, userId });
}

const ALLOWED_CHARACTER_MEDIA_ROLES = new Set(["sheet", "detail"]);

/**
 * Attaches `sheet` or `detail` media to a character while respecting pure role semantics
 * and detail media quotas.
 *
 * @param {object} input
 * @param {string} input.characterId
 * @param {string} input.userId
 * @param {object|null} [input.file=null]
 * @param {string|null} [input.mediaId=null]
 * @param {string|null} [input.imageUrl=null]
 * @param {"detail"|"sheet"} [input.role="detail"]
 * @param {string|null} [input.projectId=null]
 * @param {object|null} [input.characterService=null]
 * @returns {Promise<object>}
 */
export async function addCharacterMedia({
    characterId,
    userId,
    file = null,
    mediaId = null,
    imageUrl = null,
    role = "detail",
    projectId = null,
    characterService = null,
} = {}) {
    if (!isNonEmptyString(characterId)) {
        throw new CharactersValidationError("characterId is required to add character media", {
            field: "characterId",
        });
    }
    if (!isNonEmptyString(userId)) {
        throw new CharactersValidationError("userId is required to add character media", {
            field: "userId",
        });
    }
    if (!file && !isNonEmptyString(mediaId) && !isNonEmptyString(imageUrl)) {
        throw new CharactersValidationError("Either file, mediaId, or imageUrl is required to add character media", {
            field: "mediaId",
        });
    }

    const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "";
    if (!ALLOWED_CHARACTER_MEDIA_ROLES.has(normalizedRole)) {
        throw new CharactersValidationError(
            `Invalid character media role "${role}". Allowed roles: sheet, detail`,
            { field: "role" }
        );
    }

    const svc = resolveCharacterService(characterService);
    const payload = {
        characterId,
        userId,
        file,
        mediaId,
        imageUrl,
        projectId,
    };

    if (normalizedRole === "sheet") {
        return await svc.setCharacterSheetMedia(payload);
    }
    return await svc.addMediaToCharacter(payload);
}

/**
 * Unlinks a detail media item from a character and safely reaps orphan records.
 *
 * @param {object} input
 * @param {string} input.characterId
 * @param {string} input.mediaId
 * @param {string} input.userId
 * @param {object|null} [input.characterService=null]
 * @returns {Promise<object>}
 */
export async function removeCharacterMedia({
    characterId,
    mediaId,
    userId,
    characterService = null,
} = {}) {
    if (!isNonEmptyString(characterId)) {
        throw new CharactersValidationError("characterId is required to remove character media", {
            field: "characterId",
        });
    }
    if (!isNonEmptyString(mediaId)) {
        throw new CharactersValidationError("mediaId is required to remove character media", {
            field: "mediaId",
        });
    }
    if (!isNonEmptyString(userId)) {
        throw new CharactersValidationError("userId is required to remove character media", {
            field: "userId",
        });
    }

    const svc = resolveCharacterService(characterService);
    return await svc.removeMediaFromCharacter({ characterId, mediaId, userId });
}

/**
 * Attaches or promotes a character's `sheet` media using pure role semantics (zero `is_primary`).
 *
 * @param {object} input
 * @param {string} input.characterId
 * @param {string} input.userId
 * @param {object|null} [input.file=null]
 * @param {string|null} [input.mediaId=null]
 * @param {string|null} [input.imageUrl=null]
 * @param {string|null} [input.projectId=null]
 * @param {object|null} [input.characterService=null]
 * @returns {Promise<object>}
 */
export async function setCharacterSheetMedia({
    characterId,
    userId,
    file = null,
    mediaId = null,
    imageUrl = null,
    projectId = null,
    characterService = null,
} = {}) {
    if (!isNonEmptyString(characterId)) {
        throw new CharactersValidationError("characterId is required to set character sheet media", {
            field: "characterId",
        });
    }
    if (!isNonEmptyString(userId)) {
        throw new CharactersValidationError("userId is required to set character sheet media", {
            field: "userId",
        });
    }
    if (!file && !isNonEmptyString(mediaId) && !isNonEmptyString(imageUrl)) {
        throw new CharactersValidationError("Either file, mediaId, or imageUrl is required to set character sheet media", {
            field: "mediaId",
        });
    }

    const svc = resolveCharacterService(characterService);
    return await svc.setCharacterSheetMedia({
        characterId,
        userId,
        file,
        mediaId,
        imageUrl,
        projectId,
    });
}

const CHARACTER_VISUAL_ROLE_PRIORITY = Object.freeze([
    "sheet",
    "detail",
]);
const CHARACTER_SHEET_ROLES = new Set(["sheet"]);

function parseCharacterMediaTimestampMs(item) {
    const raw = item?.created_at || item?.character_media_created_at || item?.create_time || null;
    if (!raw) return -Infinity;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? -Infinity : ms;
}

export async function resolveCharacterVisualMedia(characterId, { charMediaRepo, mediaRepository = null } = {}) {
    const repo = charMediaRepo || characterMediaRepository;
    if (!characterId || !repo || typeof repo.findByCharacter !== "function") {
        return [];
    }

    let rawRows = [];
    try {
        rawRows = (await repo.findByCharacter(characterId)) || [];
    } catch {
        return [];
    }

    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

    const mediaById = await resolveMissingMediaRecords(rawRows, mediaRepository);
    const hydrated = [];
    for (let i = 0; i < rawRows.length; i++) {
        const item = rawRows[i];
        if (!item) continue;
        if (item.status !== undefined || item.url !== undefined) {
            hydrated.push({ item, index: i });
            continue;
        }
        const itemId = item.media_id || item.mediaId || item.id;
        const embedded = Array.isArray(item.media) ? item.media[0] : item.media;
        const full = (itemId ? mediaById.get(itemId) : null) || (embedded && typeof embedded === "object" ? embedded : null);
        hydrated.push({
            item: full ? { ...item, ...full, id: full.id || itemId } : item,
            index: i,
        });
    }

    const rolePriority = new Map(CHARACTER_VISUAL_ROLE_PRIORITY.map((r, idx) => [r, idx]));
    const defaultRank = rolePriority.size;

    const validEntries = hydrated.filter(({ item }) => isCompletedHttpMedia(item));
    validEntries.sort((a, b) => {
        const aRole = String(a.item.role || a.item.mediaRole || "").toLowerCase();
        const bRole = String(b.item.role || b.item.mediaRole || "").toLowerCase();
        const aRank = rolePriority.has(aRole) ? rolePriority.get(aRole) : defaultRank;
        const bRank = rolePriority.has(bRole) ? rolePriority.get(bRole) : defaultRank;
        if (aRank !== bRank) return aRank - bRank;

        if (aRole === "sheet" && bRole === "sheet") {
            const aTs = parseCharacterMediaTimestampMs(a.item);
            const bTs = parseCharacterMediaTimestampMs(b.item);
            if (aTs !== bTs) return bTs - aTs;
            return b.index - a.index;
        }

        return a.index - b.index;
    });

    const seenUrls = new Set();
    const results = [];
    for (const { item } of validEntries) {
        const url = item.url.trim();
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({
            mediaId: item.media_id || item.id || null,
            id: item.media_id || item.id || null,
            url,
            role: item.role || item.mediaRole || null,
            status: item.status,
        });
    }

    return results;
}

/**
 * Retrieves normalized prompt context (traits, description, visual references from `character_media`)
 * for a character.
 *
 * @param {object} input
 * @param {string} input.characterId - Target character UUID
 * @param {string} [input.userId] - Optional owner userId for access control assertion
 * @param {object} [input.characterMediaRepository] - Optional repository override (testing)
 * @param {object} [input.mediaRepository] - Optional repository override (testing)
 * @returns {Promise<{ id: string, characterId: string, workflowId: string|null, name: string, description: string, traits: object, referenceMediaUrls: string[], sheetImages: string[], detailImages: string[] }>}
 */
export async function getCharacterPromptContext({
    characterId,
    userId = null,
    characterMediaRepository: charMediaRepoOverride = null,
    mediaRepository = null,
} = {}) {
    if (!characterId) {
        throw new CharactersValidationError("characterId is required to retrieve prompt context", {
            field: "characterId",
        });
    }

    if (userId) {
        await identityTools.assertOwns("character", characterId, userId);
    }

    const char = await characterRepository.findByCharacterId(characterId);
    if (!char) {
        throw new CharactersNotFoundError(`Character "${characterId}" not found`, { characterId });
    }

    const resolvedId = char.id || characterId;
    const profile = char.profile && typeof char.profile === "object" ? char.profile : {};
    const traits = (char.traits && typeof char.traits === "object" ? char.traits : null)
        || (profile.traits && typeof profile.traits === "object" ? profile.traits : {});

    const visualMedia = await resolveCharacterVisualMedia(resolvedId, {
        charMediaRepo: charMediaRepoOverride || characterMediaRepository,
        mediaRepository,
    });

    const referenceMediaUrls = visualMedia.map((m) => m.url);
    const sheetImages = visualMedia
        .filter((m) => CHARACTER_SHEET_ROLES.has(String(m.role || "").toLowerCase()))
        .map((m) => m.url);
    const detailImages = visualMedia
        .filter((m) => !sheetImages.includes(m.url))
        .map((m) => m.url);

    return {
        id: resolvedId,
        characterId: resolvedId,
        workflowId: null,
        name: char.name || char.title || "",
        description: char.description || char.character_info || "",
        traits,
        referenceMediaUrls,
        sheetImages,
        detailImages,
    };
}

/**
 * Validates that a character exists and is accessible to the calling user.
 *
 * @param {object} input
 * @param {string} input.characterId
 * @param {string} [input.userId]
 * @returns {Promise<boolean>}
 */
export async function validateCharacterExists({ characterId, userId = null } = {}) {
    if (!characterId) {
        throw new CharactersValidationError("characterId is required for validation", {
            field: "characterId",
        });
    }

    const char = await characterRepository.findByCharacterId(characterId);
    if (!char) {
        throw new CharactersNotFoundError(`Character "${characterId}" not found`, { characterId });
    }

    if (userId) {
        await identityTools.assertOwns("character", characterId, userId);
    }

    return true;
}

/**
 * Atomically creates a processing `public.media` placeholder row and attaches it to
 * `public.character_media` with `role: "sheet"`. If attachment fails, deletes the
 * placeholder media row so no orphan row remains.
 *
 * @param {object} db - Optional db handle (`{ media, characterMedia }`) for tests/container
 * @param {object} params
 * @param {string} params.characterId
 * @param {string} [params.mediaId]
 * @param {string} params.projectId
 * @param {string} params.userId
 * @param {string} [params.stepId="character_sheet"]
 * @param {number|null} [params.width=null]
 * @param {number|null} [params.height=null]
 * @param {object|null} [params.generationConfig=null]
 * @returns {Promise<{ mediaId: string, characterId: string, media: object|null }>}
 */
export async function createCharacterSheetPlaceholderAtomic(
    db = {},
    {
        characterId,
        mediaId = null,
        projectId,
        userId,
        stepId = "character_sheet",
        width = null,
        height = null,
        generationConfig = null,
    } = {}
) {
    if (!isNonEmptyString(characterId)) {
        throw new CharactersValidationError("characterId is required to create a character sheet placeholder", {
            field: "characterId",
        });
    }
    if (!isNonEmptyString(projectId)) {
        throw new CharactersValidationError("projectId is required to create a character sheet placeholder", {
            field: "projectId",
        });
    }
    if (!isNonEmptyString(userId)) {
        throw new CharactersValidationError("userId is required to create a character sheet placeholder", {
            field: "userId",
        });
    }

    const mediaRepo = db?.media || getMediaRepositorySafe();
    if (!mediaRepo || typeof mediaRepo.createMedia !== "function") {
        throw new CharactersError(
            "CHARACTERS_CONFIGURATION_ERROR",
            "MediaRepository is required to create a character sheet placeholder",
            { type: "PROGRAMMER", category: "SERVER_FAULT", statusCode: 500 }
        );
    }

    const charMediaRepo = db?.characterMedia || characterMediaRepository;
    const payload = {
        ...(mediaId ? { id: mediaId } : {}),
        project_id: projectId,
        user_id: userId,
        step_id: stepId,
        media_type: "image",
        status: "processing",
        url: null,
        width,
        height,
        generation_config: generationConfig,
    };

    const createdMedia = await mediaRepo.createMedia(payload);
    const persistedMediaId = createdMedia?.id || mediaId;

    if (charMediaRepo && typeof charMediaRepo.attachMedia === "function") {
        try {
            await charMediaRepo.attachMedia({
                characterId,
                mediaId: persistedMediaId,
                role: "sheet",
            });
        } catch (attachErr) {
            if (persistedMediaId && typeof mediaRepo.deleteById === "function") {
                await mediaRepo.deleteById(persistedMediaId).catch(() => {});
            }
            throw attachErr;
        }
    }

    return {
        mediaId: persistedMediaId,
        characterId,
        media: createdMedia || null,
    };
}

export {
    CHARACTER_SHEET_UPLOAD_POLICY,
    CHARACTER_DETAIL_UPLOAD_POLICY,
    formatCharacterMediaItem,
    resolveCharacterSheetMedia,
    toV1CharacterMediaItem,
    toV1CharacterDto,
    CharacterRepository,
    CharacterMediaRepository,
    CharacterService,
    CharacterMediaService,
    CharactersError,
    CharactersValidationError,
    CharactersNotFoundError,
    CharactersConflictError,
    CharactersUnauthorizedError,
};
